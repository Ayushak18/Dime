import { z } from "zod";
import { credit, id, orderInput, quote, timestamp } from "./schemas.js";

const envelope = {
  version: z.literal(1),
  commandId: z.uuid(),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  receivedAt: timestamp,
};

export const command = z.discriminatedUnion("type", [
  z.strictObject({
    ...envelope,
    type: z.literal("PlaceOrder"),
    source: z.literal("api"),
    payload: orderInput.extend({ userId: id, orderId: id }),
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("CancelOrder"),
    source: z.literal("api"),
    payload: z.strictObject({ userId: id, orderId: id }),
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("CreditWallet"),
    source: z.literal("accounts"),
    payload: credit,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("UpdateMarketPrice"),
    source: z.literal("simulator"),
    payload: quote,
  }),
]);

export type Command = z.infer<typeof command>;
