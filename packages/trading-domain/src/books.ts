import { AccountStore } from "./accounts.js";
import { quoteFills, triggeredOrders } from "./matching.js";
import { TradingError, type ActiveOrder, type Order } from "./model.js";

type Book = { bids: ActiveOrder[]; asks: ActiveOrder[]; waiting: ActiveOrder[] };

function clone(book?: Book): Book {
  return {
    bids: book?.bids.slice() ?? [],
    asks: book?.asks.slice() ?? [],
    waiting: book?.waiting.slice() ?? [],
  };
}

function limit(row: ActiveOrder) {
  if (!("limitPriceCents" in row.terms)) throw new Error("Missing book price");
  return row.terms.limitPriceCents;
}

function queue(book: Book, row: ActiveOrder) {
  if (row.status === "WAITING") return book.waiting;
  return row.side === "BUY" ? book.bids : book.asks;
}

// New sequences always follow existing orders at the same price.
function insert(book: Book, row: ActiveOrder) {
  const rows = queue(book, row);
  let low = 0,
    high = rows.length;
  if (row.status === "WAITING") return rows.push(row);
  const price = limit(row);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const other = limit(rows[mid]);
    if (row.side === "BUY" ? other >= price : other <= price) low = mid + 1;
    else high = mid;
  }
  rows.splice(low, 0, row);
}

function candidates(book: Book, order: Order, quote: number) {
  const buy = order.side === "BUY";
  const rows = buy ? book.asks : book.bids;
  const boundary = "limitPriceCents" in order.terms ? order.terms.limitPriceCents : quote;
  let quantity = order.quantity;
  let end = 0;
  for (const row of rows) {
    if (buy ? limit(row) > boundary : limit(row) < boundary) break;
    end++;
    quantity -= row.remaining;
    if (quantity <= 0) break;
  }
  return rows.slice(0, end);
}

export class OrderBooks {
  #accounts = new AccountStore();
  #books = new Map<string, Book>();
  #active = new Map<string, ActiveOrder>();
  #sequence = 0n;
  #version = 0;

  constructor(state?: ReturnType<AccountStore["exportState"]> & { sequence: bigint }) {
    if (!state) return;
    const copy = structuredClone(state);
    this.#accounts = new AccountStore(copy);
    this.#sequence = copy.sequence;
    const rows = [...copy.wallets.values()].flatMap((w) => [...w.orders.values()]);
    let last = 0n;
    for (const row of rows.sort((a, b) => (a.sequence < b.sequence ? -1 : 1))) {
      if (this.#active.has(row.orderId) || row.sequence <= last || row.sequence > copy.sequence)
        throw new Error("Invalid book priority");
      last = row.sequence;
      const book = this.#books.get(row.symbol) ?? clone();
      insert(book, row);
      this.#books.set(row.symbol, book);
      this.#active.set(row.orderId, row);
    }
  }

  exportState() {
    return { ...this.#accounts.exportState(), sequence: this.#sequence };
  }

  read(userId: string, symbol: string) {
    return this.#accounts.read(userId, symbol);
  }

  snapshot(symbol: string) {
    return structuredClone(this.#books.get(symbol) ?? clone());
  }

  begin() {
    const version = this.#version;
    let sequence = this.#sequence;
    const accounts = this.#accounts.begin();
    const books = new Map<string, Book>();
    const edits = new Map<string, ActiveOrder | null>();
    let closed = false;
    const check = () => {
      if (closed || version !== this.#version) throw new Error("Closed or stale book batch");
    };
    const lookup = (id: string) => (edits.has(id) ? edits.get(id) : this.#active.get(id));
    const writable = (symbol: string) => {
      check();
      let book = books.get(symbol);
      if (!book) {
        book = clone(this.#books.get(symbol));
        books.set(symbol, book);
      }
      return book;
    };

    function execute(order: Order, quote: number, waiting?: ActiveOrder) {
      const book = writable(order.symbol);
      const makers = !waiting && "stopPriceCents" in order.terms ? [] : candidates(book, order, quote);
      const priority = sequence + 1n;
      const plan = waiting
        ? accounts.trigger(order.userId, order.orderId, quote, priority, makers)
        : accounts.place(order, quote, priority, makers);
      sequence = priority;
      if (waiting) book.waiting.splice(book.waiting.indexOf(waiting), 1);

      // Matching consumes a prefix. A partial maker keeps its original priority.
      const opposite = order.side === "BUY" ? book.asks : book.bids;
      let consumed = 0;
      for (const fill of plan.fills) {
        if (fill.makerOrderId === null) continue;
        const maker = opposite[consumed];
        if (maker?.orderId !== fill.makerOrderId || maker.remaining < fill.quantity) {
          closed = true;
          accounts.discard();
          throw new Error("Account and book priority diverged");
        }
        const remaining = maker.remaining - fill.quantity;
        if (remaining) {
          const partial: ActiveOrder = { ...maker, status: "PARTIALLY_FILLED", remaining };
          opposite[consumed] = partial;
          edits.set(maker.orderId, partial);
        } else {
          edits.set(maker.orderId, null);
          consumed++;
        }
      }
      opposite.splice(0, consumed);
      if (plan.status === "FILLED") edits.set(order.orderId, null);
      else {
        const row: ActiveOrder = {
          ...order,
          terms: { ...order.terms },
          sequence,
          remaining: plan.remaining,
          status: plan.status,
        };
        insert(book, row);
        edits.set(row.orderId, row);
      }
      return { ...plan, sequence: priority };
    }

    return {
      credit: accounts.credit,
      read: accounts.read,
      snapshot: (symbol: string) => {
        check();
        return structuredClone(books.get(symbol) ?? this.#books.get(symbol) ?? clone());
      },
      active(orderId: string) {
        check();
        const row = lookup(orderId);
        return row ? structuredClone(row) : undefined;
      },
      place(order: Order, quote: number) {
        check();
        if (lookup(order.orderId)) throw new TradingError("IDEMPOTENCY_CONFLICT");
        return execute(order, quote);
      },
      tick(symbol: string, price: number) {
        const book = writable(symbol);
        const fills = quoteFills([...book.bids, ...book.asks], symbol, price);
        return fills.map((fill) => {
          const row = lookup(fill.makerOrderId!);
          if (!row) throw new Error("Missing tick maker");
          const leg = accounts.tickFill(row, fill.quantity, price);
          const rows = queue(book, row);
          if (rows[0] !== row) throw new Error("Tick order mismatch");
          const remaining = row.remaining - fill.quantity;
          const next: ActiveOrder | null = remaining
            ? { ...row, remaining, status: "PARTIALLY_FILLED" }
            : null;
          if (next) rows[0] = next;
          else rows.shift();
          edits.set(row.orderId, next);
          return { maker: structuredClone(row), leg };
        });
      },
      triggered: (symbol: string, quote: number) => {
        check();
        const rows = (books.get(symbol) ?? this.#books.get(symbol))?.waiting ?? [];
        return triggeredOrders(rows, symbol, quote).map((row) => row.orderId);
      },
      trigger(orderId: string, quote: number) {
        check();
        const row = lookup(orderId);
        if (row?.status !== "WAITING") throw new TradingError("INVALID_STOP");
        return execute(row, quote, row);
      },
      cancel(userId: string, orderId: string) {
        check();
        const row = lookup(orderId);
        if (!row || row.userId !== userId) throw new TradingError("NOT_CANCELLABLE");
        const rows = queue(writable(row.symbol), row);
        const result = accounts.cancel(userId, orderId);
        rows.splice(rows.indexOf(row), 1);
        edits.set(orderId, null);
        return result;
      },
      commit: () => {
        check();
        accounts.commit();
        for (const [symbol, book] of books) this.#books.set(symbol, book);
        for (const [id, row] of edits) {
          if (row) this.#active.set(id, row);
          else this.#active.delete(id);
        }
        this.#sequence = sequence;
        this.#version++;
        closed = true;
      },
      discard() {
        accounts.discard();
        closed = true;
      },
    };
  }
}
