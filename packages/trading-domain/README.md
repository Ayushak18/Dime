# Dime trading domain · Phases 12.2–12.4

TypeScript rules and in-memory state for the experimental V2 branch. No database, broker,
wall clock, ID generator or mutable global state. The existing API still
executes V1. Batch commits only update process memory. Installation uses a local file dependency on the Phase 12.1 package.

## Verify from the repository root (Node 22.17)

```sh
npm ci --prefix packages/event-contracts
npm test --prefix packages/event-contracts
npm ci --prefix packages/trading-domain
npm test --prefix packages/trading-domain
npm run test:parity --prefix packages/trading-domain
```

Rebuild contracts when their types change. Only the optional parity test
loads the V1 matcher, using Node's experimental TypeScript stripping. It
compares 1,000 seeded books, including rejected self-crosses. It does not
test the PostgreSQL transaction or Kafka delivery.

## Calling the domain

Parse the command with @dime/event-contracts and deduplicate it before
calling planOrder. The engine supplies a consistent snapshot. Its active
array must contain every active order of the submitting account across
symbols and every resting order for the traded symbol, each exactly once.
Use unique order IDs and book sequences. Only pass validated active orders.
A missing reservation in that snapshot can overstate buying power.

```js
import { planOrder, settle } from "@dime/trading-domain";

const order = {
  orderId: "o1", userId: "u1", symbol: "AAPL", side: "BUY",
  quantity: 3, terms: { kind: "MARKET" },
};
const account = { userId: "u1", balanceCents: 100000n, holdings: new Map() };
const plan = planOrder(order, {
  account, active: [], quotes: new Map([["AAPL", 20000]]),
});
const fill = plan.fills[0];
const result = settle(account.balanceCents, undefined, order.side, fill.quantity, fill.priceCents);
// result.balanceCents === 40000n. The input account still contains 100000n.
```

## Integration rules

- Match opposite limits by price, then bigint sequence. A null makerOrderId
  denotes simulated market liquidity. V1 limit orders can match existing
  users immediately. A remaining limit rests until a later match or tick.
- A plan's reserved amount covers the unfilled remainder. The account's
  balance is total settled cash, including amounts currently reserved.
  Never debit cash a second time when releasing a reservation.
- For a quote, apply triggeredOrders in sequence. Call planTrigger against
  the updated snapshot for each. Replace its old reservation and assign a
  new priority sequence on activation. An unaffordable gap needs a trigger
  cancellation. After triggers, use quoteFills on the updated book.
- For an owned live cancellation, planCancellation gives the remaining
  quantity and release. The caller handles terminal replays separately.
- settle computes one account leg, including half-up remaining basis.
  Null means remove the closed position. Validate capacity first. Apply all
  legs to tentative state in fill order and include both sides for a real
  counterparty. Only publish the result after durable commit.
- TradingError.reason is a domain rejection. Invalid snapshots and numeric
  overflow are invariant errors. Abort the plan rather than committing a
  partial result. Quote freshness, idempotency, account state, sequence
  allocation, atomic commit and recovery belong to the engine.

## In-memory accounts (Phase 12.3)

One engine owns an `AccountStore`. Use validated command payloads. A batch
sees its own changes, while store reads see only committed balances. Cash
is shared across symbols. Share reservations apply to one symbol only.
Active orders are the source of reservation amounts.

```ts
const store = new AccountStore();
const batch = store.begin();
batch.credit({ userId: "u", creditId: "opening-u", amountCents: "1000" });
batch.place({
  userId: "u", orderId: "bid", symbol: "AAPL", side: "BUY", quantity: 8,
  terms: { kind: "LIMIT", limitPriceCents: 100 },
}, 110, 1n);
batch.read("u", "AAPL")?.availableCents; // 200n
batch.commit(); // In production, only after the ledger confirms the decision.
```

Pass the full set of eligible external maker references from the book to
`place` and `trigger`. Own orders are included automatically for self-cross
checks. An empty maker list assumes no external liquidity beyond the simulator.
A failed command leaves earlier staged changes intact. On an unaffordable
stop gap the caller must cancel the waiting order in the same batch.
Discard the batch on invariant errors or failed persistence.

This store is process-local. The engine must serialize batches, allocate
unique order IDs and priorities, check quote freshness, and deduplicate
terminal retries. Credit IDs are retained for the store's lifetime.

## Order books (Phase 12.4)

Use one `OrderBooks` instance for the engine. It owns its account store.
Start a batch with `books.begin()`, credit accounts as above, then use
`batch.place(order, quoteCents)` and `batch.cancel(userId, orderId)`.
The book allocates bigint priority sequences and supplies crossing makers.
Each symbol has descending bids, ascending asks and a separate waiting list.
Equal prices follow arrival order. Partial makers keep their priority.
Market orders use the simulator for any residual after eligible makers.

For each ID from `batch.triggered(symbol, quoteCents)`, call
`batch.trigger(id, quoteCents)` in order. Activation receives fresh priority.
The caller handles gap cancellations and later tick liquidity. Snapshots
include internal account identifiers and waiting stops. Keep them private.

Commit publishes account and book changes together in memory. Discard
on invariant failure. The caller supplies unique IDs and validated quotes
and handles terminal retries. Each batch copies touched symbol arrays on
first write. Insertion and cancellation can shift a full side of the book.
Measure with representative depth before making throughput claims.
