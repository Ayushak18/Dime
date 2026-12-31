BEGIN;
CREATE SCHEMA IF NOT EXISTS dime_v2;
SET LOCAL search_path = dime_v2, pg_catalog;

CREATE TABLE IF NOT EXISTS checkpoint (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  next_offset bigint NOT NULL DEFAULT 0 CHECK (next_offset >= 0),
  last_command_offset bigint NOT NULL DEFAULT -1,
  cluster_id text
);
INSERT INTO checkpoint DEFAULT VALUES ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS records (
  ledger_offset bigint PRIMARY KEY,
  command_offset bigint UNIQUE NOT NULL,
  command_id uuid NOT NULL,
  digest text NOT NULL,
  decided_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS receipts (
  command_id uuid PRIMARY KEY,
  ledger_offset bigint NOT NULL REFERENCES records,
  original_offset bigint NOT NULL REFERENCES records,
  actor text,
  kind text NOT NULL,
  order_id text,
  status text NOT NULL CHECK(status IN ('ACCEPTED','REJECTED')),
  reason text
);
CREATE TABLE IF NOT EXISTS applied_events (
  event_id uuid PRIMARY KEY,
  ledger_offset bigint NOT NULL REFERENCES records
);
CREATE TABLE IF NOT EXISTS wallets (
  user_id text PRIMARY KEY,
  balance_cents bigint NOT NULL CHECK(balance_cents >= 0)
);
CREATE TABLE IF NOT EXISTS credits (
  credit_id text PRIMARY KEY,
  user_id text NOT NULL,
  amount_cents bigint NOT NULL CHECK(amount_cents > 0)
);
CREATE TABLE IF NOT EXISTS positions (
  user_id text REFERENCES wallets,
  symbol text,
  quantity integer NOT NULL CHECK(quantity > 0),
  cost_basis_cents bigint NOT NULL CHECK(cost_basis_cents > 0),
  PRIMARY KEY(user_id,symbol)
);
CREATE TABLE IF NOT EXISTS orders (
  order_id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES wallets,
  symbol text NOT NULL,
  side text NOT NULL CHECK(side IN ('BUY','SELL')),
  terms jsonb NOT NULL,
  quantity integer NOT NULL CHECK(quantity>0),
  remaining integer NOT NULL CHECK(remaining BETWEEN 0 AND quantity),
  priority bigint NOT NULL,
  status text NOT NULL CHECK(status IN ('WAITING','OPEN','PARTIALLY_FILLED','FILLED','CANCELLED')),
  reserved_cents bigint NOT NULL DEFAULT 0 CHECK(reserved_cents>=0),
  reserved_shares integer NOT NULL DEFAULT 0 CHECK(reserved_shares>=0),
  cancellation_reason text
);
CREATE INDEX IF NOT EXISTS active_orders ON orders(user_id,symbol) WHERE remaining>0;
CREATE TABLE IF NOT EXISTS trades (
  trade_id text PRIMARY KEY,
  ledger_offset bigint NOT NULL REFERENCES records,
  order_id text NOT NULL REFERENCES orders,
  user_id text NOT NULL REFERENCES wallets,
  symbol text NOT NULL,
  side text NOT NULL,
  quantity integer NOT NULL CHECK(quantity>0),
  price_cents integer NOT NULL CHECK(price_cents>0)
);
-- Stop triggers can change matching priority. Freeze the original on first change.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS original_priority bigint;
CREATE INDEX IF NOT EXISTS order_history_by_account ON orders(user_id, coalesce(original_priority,priority) DESC, order_id DESC);
CREATE INDEX IF NOT EXISTS user_trades ON trades(user_id,ledger_offset);
CREATE TABLE IF NOT EXISTS quotes (
  symbol text PRIMARY KEY,
  price_cents integer NOT NULL CHECK(price_cents>0),
  quoted_at timestamptz NOT NULL
);
CREATE OR REPLACE VIEW available_cash AS
SELECT w.*, r.reserved_cents, w.balance_cents-r.reserved_cents AS available_cents
FROM wallets w CROSS JOIN LATERAL (
 SELECT COALESCE(sum(o.reserved_cents),0)::bigint AS reserved_cents
 FROM orders o WHERE o.user_id=w.user_id AND remaining>0
) r;
CREATE OR REPLACE VIEW available_positions AS
SELECT p.*, r.reserved_shares, p.quantity-r.reserved_shares AS available_shares
FROM positions p CROSS JOIN LATERAL (
 SELECT COALESCE(sum(o.reserved_shares),0) AS reserved_shares
 FROM orders o WHERE o.user_id=p.user_id AND o.symbol=p.symbol AND remaining>0
) r;
CREATE TABLE IF NOT EXISTS price_history (
  symbol text NOT NULL,
  quoted_at timestamptz NOT NULL,
  price_cents integer NOT NULL CHECK(price_cents > 0),
  PRIMARY KEY(symbol,quoted_at)
);
CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY,
  user_id text NOT NULL,
  ledger_offset bigint NOT NULL REFERENCES records,
  ordinal integer NOT NULL,
  kind text NOT NULL,
  message text NOT NULL,
  occurred_at timestamptz NOT NULL,
  read_at timestamptz
);
CREATE INDEX IF NOT EXISTS inbox_by_user ON notifications(user_id,ledger_offset DESC,ordinal DESC);
CREATE INDEX IF NOT EXISTS orders_by_user ON orders(user_id,priority DESC);
CREATE INDEX IF NOT EXISTS order_trades ON trades(order_id,ledger_offset);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS triggered_at timestamptz;
COMMIT;
