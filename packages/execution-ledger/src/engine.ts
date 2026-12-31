import { randomUUID } from "node:crypto";
import { command, ledgerRecord, topics, type Command, type LedgerRecord } from "@dime/event-contracts";
import { OrderBooks, TradingError } from "@dime/trading-domain";
import type { Producer } from "kafkajs";
import { decide, rejection, type Quote } from "./decision.js";

import { saveSnapshot } from "./recovery.js";
import { identify, type State, type Identity } from "./state.js";
export const groupId = "dime.execution.v1";
export class SplitBatch extends Error {}
type Input = { offset: string; key: Buffer | null; value: Buffer | null };

export class LedgerEngine {
  #books = new OrderBooks();
  #quotes = new Map<string, Quote>();
  #keys = new Map<string, Identity>();
  #receipts = new Map<string, Identity>();
  #orders = new Set<string>();
  #legacy = new Set<string>();
  #last = -1n;
  #ledger = -1n;
  exportState(): State {
    return structuredClone(this.#checkpointState());
  }
  // saveSnapshot serializes synchronously before yielding. Never expose live maps.
  async persist(dir: string, source: string) {
    if (this.#last >= 0n) await saveSnapshot(dir, source, this.#checkpointState());
  }
  indexSizes() {
    return {
      receipt_entries: this.#receipts.size,
      key_entries: this.#keys.size,
      order_entries: this.#orders.size,
    };
  }
  #checkpointState(): State {
    return {
      book: this.#books.exportState(),
      quotes: this.#quotes,
      legacy: this.#legacy,
      orders: this.#orders,
      receipts: this.#receipts,
      keys: this.#keys,
      last: this.#last,
      ledger: this.#ledger,
    };
  }
  #busy = false;
  #halted = false;

  constructor(
    private readonly producer: Pick<Producer, "transaction">,
    private readonly maxQuoteAgeMs: number,
    recovered?: State,
  ) {
    if (recovered) {
      const state = structuredClone(recovered);
      this.#books = new OrderBooks(state.book);
      this.#quotes = state.quotes;
      this.#keys = state.keys;
      this.#legacy = state.legacy ?? new Set();
      this.#receipts = state.receipts;
      this.#orders = state.orders;
      this.#last = state.last;
      this.#ledger = state.ledger;
    }
    if (!Number.isSafeInteger(maxQuoteAgeMs) || maxQuoteAgeMs < 1) throw new RangeError("Invalid quote age");
  }

  read(userId: string, symbol: string) {
    return this.#books.read(userId, symbol);
  }
  snapshot(symbol: string) {
    return this.#books.snapshot(symbol);
  }
  get halted() {
    return this.#halted;
  }

  async process(input: Input, ownsPartition: () => boolean): Promise<LedgerRecord> {
    return (await this.processBatch([input], ownsPartition))[0];
  }
  async processBatch(inputs: Input[], ownsPartition: () => boolean): Promise<LedgerRecord[]> {
    if (!inputs.length || inputs.length > 32) throw new Error("Invalid decision batch");
    if (this.#busy || this.#halted) throw new Error("Execution engine busy or halted");
    this.#busy = true;
    const batch = this.#books.begin();
    try {
      let last = this.#last;
      const receipts = new Map<string, Identity>(),
        keys = new Map<string, Identity>(),
        orders = new Set<string>(),
        quotes = new Map(this.#quotes);
      const records: LedgerRecord[] = [];
      const messages = [];
      let bytes = 0;
      for (const input of inputs) {
        if (
          !ownsPartition() ||
          !input.value ||
          !/^(0|[1-9][0-9]*)$/.test(input.offset) ||
          BigInt(input.offset) <= last
        )
          throw new Error("Invalid command position or ownership");
        const c = command.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.value)));
        if (!input.key?.equals(Buffer.from(c.commandId))) throw new Error("Invalid Kafka command key");
        const now = Date.now();
        const base = {
          version: 1,
          command: c,
          commandOffset: input.offset,
          decidedAt: new Date(now).toISOString(),
        };
        const identity = identify(c, input.offset);
        const receipt = receipts.get(c.commandId) ?? this.#receipts.get(c.commandId);
        if (receipt && (receipt.scope !== identity.scope || receipt.intent !== identity.intent))
          throw new Error("Command ID reused for another intent");
        const prior = receipt ?? keys.get(identity.scope) ?? this.#keys.get(identity.scope);
        const duplicate = prior?.intent === identity.intent ? prior : undefined;
        let record: LedgerRecord;
        if (duplicate) {
          record = ledgerRecord.parse({
            ...base,
            type: "CommandReplay",
            originalCommandId: duplicate.commandId,
            originalCommandOffset: duplicate.offset,
          });
        } else {
          let facts;
          try {
            if (
              prior ||
              this.#legacy.has(identity.scope) ||
              (c.type === "PlaceOrder" &&
                (orders.has(c.payload.orderId) || this.#orders.has(c.payload.orderId)))
            )
              throw new TradingError("IDEMPOTENCY_CONFLICT");
            facts = decide(batch, c, quotes, now, this.maxQuoteAgeMs);
          } catch (error) {
            if (!(error instanceof TradingError)) throw error;
            facts = rejection(c, error.reason);
          }
          record = ledgerRecord.parse({
            ...base,
            events: facts.map((f) => ({ ...f, eventId: randomUUID() })),
          });
        }
        const value = JSON.stringify(record);
        if (Buffer.byteLength(value) > 900_000) throw new Error("Ledger decision exceeds record budget");
        if (messages.length && bytes + Buffer.byteLength(value) > 900000)
          throw new SplitBatch("Batch exceeds ledger budget");
        bytes += Buffer.byteLength(value);
        messages.push({ partition: 0, key: c.commandId, value });
        records.push(record);
        last = BigInt(input.offset);
        receipts.set(c.commandId, duplicate ?? identity);
        if (!prior) keys.set(identity.scope, identity);
        if ("events" in record) {
          const first = record.events[0];
          if (first.type === "MarketPriceUpdated") quotes.set(first.payload.symbol, { ...first.payload });
          if (first.type === "OrderAccepted") orders.add(first.payload.orderId);
        }
      }
      let ledger = -1n;
      const tx = await this.producer.transaction();
      let committing = false;
      try {
        const [ack] = await tx.send({
          topic: topics.ledger,
          acks: -1,
          messages,
        });
        if (
          !ack ||
          ack.errorCode !== 0 ||
          ack.partition !== 0 ||
          ack.topicName !== topics.ledger ||
          !/^\d+$/.test(ack.baseOffset ?? "")
        )
          throw new Error("Invalid ledger acknowledgement");
        ledger = BigInt(ack.baseOffset!) + BigInt(messages.length - 1);
        await tx.sendOffsets({
          consumerGroupId: groupId,
          topics: [
            {
              topic: topics.commands,
              partitions: [{ partition: 0, offset: String(last + 1n) }],
            },
          ],
        });
        if (!ownsPartition()) throw new Error("Lost partition ownership");
        committing = true;
        await tx.commit();
      } catch (error) {
        // An uncertain commit must be reconciled from the ledger, never blindly aborted.
        if (!committing) await tx.abort();
        throw error;
      }
      batch.commit();
      this.#ledger = ledger;
      this.#last = last;
      this.#quotes = quotes;
      for (const [id, row] of receipts) this.#receipts.set(id, row);
      for (const [key, row] of keys) this.#keys.set(key, row);
      for (const id of orders) this.#orders.add(id);
      return records;
    } catch (error) {
      batch.discard();
      if (!(error instanceof SplitBatch)) this.#halted = true;
      throw error;
    } finally {
      this.#busy = false;
    }
  }
}
