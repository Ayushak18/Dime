import { z } from "zod";

export const topics = {
  commands: "dime.commands.v1",
  ledger: "dime.ledger.v1",
  results: "dime.execution-results.v1",
  marketData: "dime.market-data.v1",
} as const;

export const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const symbol = z.string().regex(/^[A-Z0-9.-]{1,32}$/);
export const positive = z.int32().positive();
export const timestamp = z.iso.datetime();
export const side = z.enum(["BUY", "SELL"]);

// JSON numbers cannot represent every bigint in the existing wallet schema.
export const unsigned = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => value.length < 19 || value <= "9223372036854775807");
export const amount = unsigned.refine((value) => value !== "0");

export const orderTerms = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("MARKET") }),
  z.strictObject({ kind: z.literal("LIMIT"), limitPriceCents: positive }),
  z.strictObject({ kind: z.literal("STOP"), stopPriceCents: positive }),
  z.strictObject({
    kind: z.literal("STOP_LIMIT"),
    stopPriceCents: positive,
    limitPriceCents: positive,
  }),
]);

export const orderInput = z.strictObject({ symbol, side, quantity: positive, terms: orderTerms });
export const quote = z.strictObject({ symbol, priceCents: positive, quotedAt: timestamp });
export const credit = z.strictObject({ userId: id, creditId: id, amountCents: amount });
