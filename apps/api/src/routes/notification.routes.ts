import { Router } from "express";
import { z } from "zod";
import prisma from "../lib/prisma.ts";
import { redis } from "../lib/redis.ts";
import { requireAuth } from "../middleware/requireAuth.ts";
import { signalNotifications } from "../services/notification-bus.ts";

const router = Router();
router.use(requireAuth, (_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

router.get("/", async (req, res) => {
  const userId = req.userId!;
  const [items, unread] = await prisma.$transaction([
    prisma.notification.findMany({
      where: { userId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 50,
      select: { id: true, kind: true, orderId: true, message: true, occurredAt: true, readAt: true },
    }),
    prisma.notification.count({ where: { userId, readAt: null } }),
  ], { isolationLevel: "RepeatableRead" });
  res.json({ status: "ok", data: { items, unread } });
});

router.patch("/:id/read", async (req, res) => {
  const userId = req.userId!;
  const id = req.params.id;
  const all = id === "all";
  if (!all && !z.uuid().safeParse(id).success)
    return res.status(400).json({ status: "error", message: "Invalid notification ID" });
  const { count } = await prisma.notification.updateMany({
    where: { userId, readAt: null, ...(all ? {} : { id }) }, data: { readAt: new Date() },
  });
  if (count) await signalNotifications(redis, userId);
  res.json({ status: "ok", data: { updated: count } });
});

export default router;
