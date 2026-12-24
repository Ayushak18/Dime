import { Router } from "express";
import prisma from "../lib/prisma.ts";
import { requireAuth } from "../middleware/requireAuth.ts";

const router = Router();

router.use(requireAuth);

router.get("/", async (req, res) => {
  const rows = await prisma.watchlistEntry.findMany({
    where: { userId: req.userId! },
    select: { stock: { select: { symbol: true } } },
    orderBy: { stock: { symbol: "asc" } },
  });
  res.json({ status: "ok", data: rows.map(row => row.stock.symbol) });
});

router.put("/:symbol", async (req, res) => {
  const stock = await prisma.stock.findUnique({ where: { symbol: req.params.symbol } });
  if (!stock) return res.status(404).json({ status: "error", message: "Unknown stock" });
  await prisma.watchlistEntry.createMany({
    data: [{ userId: req.userId!, stockId: stock.id }],
    skipDuplicates: true,
  });
  res.sendStatus(204);
});

router.delete("/:symbol", async (req, res) => {
  await prisma.watchlistEntry.deleteMany({
    where: { userId: req.userId!, stock: { symbol: req.params.symbol } },
  });
  res.sendStatus(204);
});

export default router;
