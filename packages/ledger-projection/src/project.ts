import { collectUpdates, writeUpdates, type DashboardUpdates } from "./dashboard.js";
import { marketFill, writeFills, type MarketFill } from "./market.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ledgerRecord, type LedgerRecord } from "@dime/event-contracts";
import type { Pool, PoolClient } from "pg";
import { applyEvent } from "./effects.js";

export async function installSchema(pool: Pool) {
  const sql = await readFile(new URL("../schema.sql", import.meta.url), "utf8");
  const db = await pool.connect();
  try {
    await db.query(sql);
  } finally {
    db.release(true);
  }
}

type Message = { offset: string; key: Buffer | null; value: Buffer | null };
export function decode(message: Message) {
  if (!message.value || !/^(0|[1-9][0-9]*)$/.test(message.offset)) throw new Error("Invalid ledger message");
  const record = ledgerRecord.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(message.value)),
  );
  if (!message.key?.equals(Buffer.from(record.command.commandId))) throw new Error("Ledger key mismatch");
  return { record, offset: message.offset, digest: createHash("sha256").update(message.value).digest("hex") };
}

async function projectRecord(db: PoolClient, offset: string, r: LedgerRecord) {
  const c = r.command;
  const actor = "userId" in c.payload ? c.payload.userId : null;
  if ("type" in r) {
    // A retry may have the same receipt ID or a new alias. Both resolve to the first decision.
    const original = await db.query(
      `SELECT a.* FROM receipts a JOIN records b ON a.original_offset=b.ledger_offset
      WHERE a.command_id=$1 AND b.command_offset=$2 AND a.actor IS NOT DISTINCT FROM $3 AND a.kind=$4`,
      [r.originalCommandId, r.originalCommandOffset, actor, c.type],
    );
    const row = original.rows[0];
    if (!row) throw new Error("Missing original decision");
    const result = await db.query(
      `INSERT INTO receipts VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT(command_id) DO UPDATE SET original_offset=EXCLUDED.original_offset
      WHERE receipts.original_offset=EXCLUDED.original_offset`,
      [c.commandId, offset, row.original_offset, actor, c.type, row.order_id, row.status, row.reason],
    );
    if (result.rowCount !== 1) throw new Error("Conflicting receipt alias");
    return;
  }
  const first = r.events[0];
  const rejected = first.type === "CommandRejected" || first.type === "OrderRejected";
  await db.query("INSERT INTO receipts VALUES ($1,$2,$2,$3,$4,$5,$6,$7)", [
    c.commandId,
    offset,
    actor,
    c.type,
    "orderId" in c.payload ? c.payload.orderId : null,
    rejected ? "REJECTED" : "ACCEPTED",
    rejected ? first.payload.reason : null,
  ]);
  // The checkpoint handles redelivery. Reusing an event at a new offset is corruption.
  await db.query("INSERT INTO applied_events SELECT unnest($1::uuid[]),$2", [
    r.events.map((e) => e.eventId),
    offset,
  ]);
  for (const event of r.events) await applyEvent(db, offset, event);
}

export async function projectBatch(
  pool: Pool,
  cluster: string,
  messages: readonly Message[],
  updates: DashboardUpdates = { prices: [], alerts: [] },
) {
  const rows = messages.map(decode);
  if (!cluster || !rows.length) throw new Error("Missing ledger source");
  const db = await pool.connect();
  let broken = false;
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL search_path=pg_catalog,dime_v2,pg_temp");
    const state = (await db.query("SELECT * FROM checkpoint WHERE singleton FOR UPDATE")).rows[0];
    if (!state || (state.cluster_id && state.cluster_id !== cluster))
      throw new Error("Ledger source mismatch");
    let next = BigInt(state.next_offset);
    let last = BigInt(state.last_command_offset);
    let previous = -1n;
    const pending: MarketFill[] = [];
    const orders = new Set<string>();
    for (const { record: r, offset, digest } of rows) {
      const position = BigInt(offset);
      if (position <= previous) throw new Error("Unordered ledger delivery");
      previous = position;
      if (position < next) {
        const replay = await db.query("SELECT 1 FROM records WHERE ledger_offset=$1 AND digest=$2", [
          offset,
          digest,
        ]);
        if (!replay.rowCount) throw new Error("Conflicting ledger history");
        continue;
      }
      if (BigInt(r.commandOffset) <= last) throw new Error("Regressing command offset");
      const fill = marketFill({ record: r, offset, digest });
      if (fill) pending.push(fill);
      else {
        await writeFills(db, pending);
        await db.query("INSERT INTO records VALUES ($1,$2,$3,$4,$5)", [
          offset,
          r.commandOffset,
          r.command.commandId,
          digest,
          r.decidedAt,
        ]);
        await projectRecord(db, offset, r);
      }
      if ("events" in r) {
        collectUpdates(updates, r, offset);
        for (const event of r.events)
          if (event.type === "OrderTriggered")
            await db.query("UPDATE orders SET triggered_at=$1 WHERE order_id=$2", [
              r.decidedAt,
              event.payload.orderId,
            ]);
      }
      if ("events" in r) for (const e of r.events) if ("orderId" in e.payload) orders.add(e.payload.orderId);
      next = position + 1n;
      last = BigInt(r.commandOffset);
    }
    await writeFills(db, pending);
    if (orders.size) {
      const bad = await db.query(
        `SELECT 1 FROM orders o JOIN available_cash w USING(user_id)
        LEFT JOIN available_positions p USING(user_id,symbol)
        WHERE order_id=ANY($1::text[]) AND (available_cents<0 OR COALESCE(available_shares,0)<0
        OR o.reserved_shares>COALESCE(p.quantity,0)
        OR o.reserved_shares<>CASE WHEN side='SELL' THEN remaining ELSE 0 END
        OR o.reserved_cents<>CASE WHEN side='BUY' AND remaining>0 THEN
          remaining::bigint * COALESCE(terms->>'limitPriceCents',terms->>'stopPriceCents','0')::bigint ELSE 0 END)
        LIMIT 1`,
        [[...orders]],
      );
      if (bad.rowCount) throw new Error("Inconsistent projected reservations");
    }
    await db.query(
      "UPDATE checkpoint SET next_offset=$1,last_command_offset=$2,cluster_id=$3 WHERE singleton",
      [next, last, cluster],
    );
    await writeUpdates(db, updates);
    await db.query("COMMIT");
    return String(next);
  } catch (error) {
    try {
      await db.query("ROLLBACK");
    } catch {
      broken = true;
    }
    throw error;
  } finally {
    db.release(broken);
  }
}
