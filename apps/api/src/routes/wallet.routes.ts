import { Router } from "express";
import prisma from "../lib/prisma.ts";
import { requireAuth } from "../middleware/requireAuth.ts";

const router = Router();

router.use(requireAuth);
router.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

router.get("/", async (req, res) => {
  const wallet = await prisma.wallet.findUnique({
    where: { userId: req.userId! },
    select: { balanceCents: true },
  });
  if (!wallet) return res.status(404).json({ status: "error", message: "Wallet not found" });
  res.json({
    status: "ok",
    data: { currency: "USD", balanceCents: wallet.balanceCents.toString() },
  });
});

router.get("/transactions", async (req, res) => {
  const rows = await prisma.walletTransaction.findMany({
    where: { userId: req.userId! },
    select: { id: true, tradeId: true, type: true, amountCents: true, createdAt: true },
    orderBy: { id: "desc" },
    take: 50,
  });
  res.json({
    status: "ok",
    data: rows.map(({ tradeId, ...row }) => ({
      ...row,
      ...(tradeId ? { tradeId } : {}),
      id: row.id.toString(),
      amountCents: row.amountCents.toString(),
    })),
  });
});

export default router;
