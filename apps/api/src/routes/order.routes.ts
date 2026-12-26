import { Router } from "express";
import { requireAuth } from "../middleware/requireAuth.ts";
import { cancelOrder, executeOrder, listHoldings, listOrders, listTrades, OrderError } from "../services/order.service.ts";

const router = Router();
router.use(["/orders", "/trades", "/holdings"], requireAuth, (_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

router.post("/orders", async (req, res) => {
  const key = req.get("Idempotency-Key");
  if (!key || !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
    return res.status(400).json({ status: "error", message: "Provide a valid Idempotency-Key header" });
  }
  const { symbol, side, quantity, limitPriceCents, stopPriceCents } = req.body ?? {};
  if (typeof symbol !== "string" || !/^[A-Z0-9.-]{1,32}$/.test(symbol) ||
      (side !== "BUY" && side !== "SELL") ||
      !Number.isInteger(quantity) || quantity < 1 || quantity > 2147483647 ||
      [limitPriceCents, stopPriceCents].some(price => price !== undefined &&
        (!Number.isInteger(price) || price < 1 || price > 2147483647)) ||
      Object.keys(req.body).some(field => !["symbol", "side", "quantity", "limitPriceCents", "stopPriceCents"].includes(field))) {
    return res.status(400).json({ status: "error", message: "Expected symbol, BUY or SELL side and positive whole quantity with optional positive limitPriceCents and stopPriceCents" });
  }
  try {
    const { order, replay } = await executeOrder(req.userId!, { key, symbol, side, quantity, limitPriceCents, stopPriceCents });
    res.locals.orderId = order.id;
    res.locals.replay = replay;
    return res.status(replay ? 200 : 201).json({ status: "ok", data: order });
  } catch (error) {
    if (!(error instanceof OrderError)) throw error;
    return res.status(error.status).json({ status: "error", message: error.message });
  }
});

router.delete("/orders/:id", async (req, res) => {
  try {
    const data = await cancelOrder(req.userId!, req.params.id);
    res.locals.orderId = data.id;
    return res.json({ status: "ok", data });
  } catch (error) {
    if (!(error instanceof OrderError)) throw error;
    return res.status(error.status).json({ status: "error", message: error.message });
  }
});

router.get("/orders", async (req, res) => {
  res.json({ status: "ok", data: await listOrders(req.userId!, req.query.status === "open") });
});
router.get("/trades", async (req, res) => {
  res.json({ status: "ok", data: await listTrades(req.userId!) });
});
router.get("/holdings", async (req, res) => {
  res.json({ status: "ok", data: await listHoldings(req.userId!) });
});

export default router;
