ALTER TABLE users ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE buyer_profiles ADD COLUMN notifications_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE orders ADD COLUMN stripe_payment_intent_id TEXT;
CREATE UNIQUE INDEX idx_orders_auction_unique ON orders(auction_id);
CREATE UNIQUE INDEX idx_auction_one_open_item ON auctions(item_id) WHERE status IN ('scheduled','live');
CREATE UNIQUE INDEX idx_bid_one_active ON bids(auction_id) WHERE status='active';
ALTER TABLE auctions ADD CONSTRAINT auction_valid_window CHECK(end_time>start_time);
ALTER TABLE auctions ADD CONSTRAINT auction_positive_increment CHECK(bid_increment>0);
CREATE TABLE payment_attempts (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 order_id UUID NOT NULL REFERENCES orders(id),
 amount_cents BIGINT NOT NULL CHECK(amount_cents>0),
 currency TEXT NOT NULL DEFAULT 'usd',
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','succeeded','failed','requires_action','unknown')),
 stripe_payment_intent_id TEXT UNIQUE,
 claim_token UUID,
 lease_until TIMESTAMPTZ,
 error TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE orders ADD COLUMN current_payment_attempt_id UUID REFERENCES payment_attempts(id);
CREATE TABLE payment_events (
 id TEXT PRIMARY KEY,
 payload JSONB NOT NULL,
 processed_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
