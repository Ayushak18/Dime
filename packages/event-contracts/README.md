# @dime/event-contracts

Phase 12.1 wire contracts. This private ESM package is independent of the V1
application. From here run `npm ci` and `npm test` to build JS and declarations
and run the offline tests. No broker or database required.

```ts
import { command, ledgerEntry, type Command } from "@dime/event-contracts";

const order: Command = command.parse({
  version: 1, commandId: "8306d5b1-b2a5-4371-812d-e082c3d1c196",
  idempotencyKey: "ticket:123", receivedAt: "2026-12-31T09:00:00Z",
  source: "api", type: "PlaceOrder",
  payload: { userId: "u1", orderId: "o1", symbol: "AAPL",
    quantity: 3, side: "BUY", terms: { kind: "MARKET" } },
});

ledgerEntry.parse({
  version: 1, command: order, commandOffset: "17", decidedAt: order.receivedAt,
  events: [{ eventId: "8e3a2212-c02d-4c61-92cc-a289222fd168",
    type: "OrderRejected", payload: { userId: "u1", orderId: "o1",
      reason: "INSUFFICIENT_FUNDS" } }],
});
```

Parse the complete ledger entry before applying effects. Do not apply the
embedded command during replay. Event versions inherit the entry version.
Amounts and offsets are canonical decimal strings, unit prices and quantities
are int32. Parse amounts with BigInt. One trade describes one account leg.
TradeExecuted determines its signed cash delta. HoldingUpdated replaces
the position. Reservation releases only change the encumbered amount.

Schemas validate wire data and selected relationships within a record.
The engine must separately enforce producer permissions, unique IDs across
records, ownership, priority, available funds, price eligibility, accounting
and valid transitions from previous state. Never accept this internal
envelope directly as an authenticated HTTP request.
