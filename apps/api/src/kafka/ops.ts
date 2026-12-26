import { z } from "zod";
import db from "../lib/prisma.ts";
import { redis } from "../lib/redis.ts";
import { saveActivity } from "./activity.ts";
import { createKafka } from "./client.ts";
import { cleanOutbox, consumerLag } from "./maintenance.ts";
import { saveNotification } from "./notifications.ts";
import { groups, replay } from "./recovery.ts";

const [command, arg, ...extra] = process.argv.slice(2);
try {
  if (extra.length) throw new Error("Unexpected arguments");
  if (command === "status" && !arg) {
    const pending = { publishedAt: null };
    console.table([{
      unpublished: await db.outboxEvent.count({ where: pending }),
      oldestPending: (await db.outboxEvent.findFirst({
        where: pending, orderBy: { occurredAt: "asc" }, select: { occurredAt: true },
      }))?.occurredAt.toISOString() ?? "-",
      failed: await db.failedDelivery.count({ where: { resolvedAt: null } }),
      malformed: await db.rejectedTradingEvent.count(),
    }]);
    const admin = createKafka("dime-status").admin();
    try {
      await admin.connect();
      console.table(await consumerLag(admin));
    } finally {
      await admin.disconnect();
    }
  } else if (command === "failures" && !arg) {
    console.table(await db.failedDelivery.findMany({
      where: { resolvedAt: null }, orderBy: { failedAt: "asc" }, take: 50,
      select: { id: true, groupId: true, eventId: true, reason: true, attempts: true, failedAt: true },
    }));
  } else if (command === "replay" && z.uuid().safeParse(arg).success) {
    console.log(await replay(db, arg, {
      [groups.activity]: event => saveActivity(db, event),
      [groups.notifications]: async event => {
        await redis.connect().catch(() => console.warn("Replaying without live alerts"));
        await saveNotification(db, redis, event);
      },
    }));
  } else if (command === "cleanup" && (!arg || arg === "--apply")) {
    const apply = arg === "--apply";
    console.log(apply ? "Deleted" : "Would delete", await cleanOutbox(db, apply), "published rows");
  } else {
    throw new Error("Use status, failures, replay <failure-uuid> or cleanup [--apply]");
  }
} finally {
  redis.disconnect();
  await db.$disconnect();
}
