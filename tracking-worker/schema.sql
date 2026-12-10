-- Shared by the checkout and tracking workers. No payment or customer contact data.
CREATE TABLE IF NOT EXISTS checkout_attribution (
  reference TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consent_analytics INTEGER NOT NULL,
  consent_ads INTEGER NOT NULL,
  analytics_json TEXT NOT NULL,
  ads_json TEXT NOT NULL,
  items_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attribution_expiry ON checkout_attribution(expires_at);

CREATE TABLE IF NOT EXISTS paid_checkout (
  session_id TEXT PRIMARY KEY,
  payment_id TEXT,
  confirmed_at INTEGER NOT NULL,
  amount_total INTEGER NOT NULL,
  currency TEXT NOT NULL,
  attribution_status TEXT NOT NULL,
  consent_analytics INTEGER NOT NULL,
  consent_ads INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS paid_payment_id ON paid_checkout(payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS paid_confirmed_at ON paid_checkout(confirmed_at);

CREATE TABLE IF NOT EXISTS purchase_delivery (
  session_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(session_id, destination)
);
CREATE INDEX IF NOT EXISTS delivery_state ON purchase_delivery(state, updated_at);

CREATE TABLE IF NOT EXISTS reconciliation_state (
  name TEXT PRIMARY KEY,
  signature TEXT NOT NULL
);
