const sequelize = require('../../../config/db');

/**
 * Creates the marketplace's own tables on boot, like the other ensure* steps:
 * only CREATE ... IF NOT EXISTS, safe to run again, never throws. Nothing
 * outside the module is touched. If it can't run, the marketplace reports
 * itself unavailable (503) and the rest of Hallos carries on as normal.
 *
 * Money is always in minor units (kobo, cents). A buyer's payment leaves their
 * wallet at checkout and is held against the order (escrow_* columns) until a
 * person decides: the buyer confirms, or staff release, refund or split. Every
 * wallet movement also has a row in the wallet ledger (financial_transactions)
 * with a reference unique to the order and the movement, so it can only happen once.
 */
const STATEMENTS = [
  // One store per person. The application and the store are the same row.
  `CREATE TABLE IF NOT EXISTS marketplace_vendors (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NOT NULL UNIQUE,
    display_name VARCHAR(80) NOT NULL,
    country VARCHAR(2) NOT NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'suspended')),
    status_reason TEXT,
    status_changed_at TIMESTAMPTZ,
    slug VARCHAR(80) NOT NULL,
    store_name VARCHAR(80) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    logo_url TEXT,
    store_active BOOLEAN NOT NULL DEFAULT true,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS marketplace_vendors_slug ON marketplace_vendors (lower(slug))',
  'CREATE INDEX IF NOT EXISTS marketplace_vendors_status ON marketplace_vendors (status, applied_at)',
  // Every staff decision on a store, and the application itself: the store's history.
  `CREATE TABLE IF NOT EXISTS marketplace_vendor_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vendor_id UUID NOT NULL REFERENCES marketplace_vendors(id) ON DELETE CASCADE,
    action VARCHAR(12) NOT NULL CHECK (action IN ('applied', 'approved', 'rejected', 'suspended', 'reinstated')),
    reason TEXT,
    by_user_id INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS marketplace_vendor_events_vendor ON marketplace_vendor_events (vendor_id, created_at DESC)',

  // Offers. Never deleted once someone has bought one (orders point at them); switched off instead.
  `CREATE TABLE IF NOT EXISTS marketplace_offers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vendor_id UUID NOT NULL REFERENCES marketplace_vendors(id),
    title VARCHAR(120) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    type VARCHAR(10) NOT NULL CHECK (type IN ('digital', 'service', 'physical')),
    price_minor BIGINT NOT NULL CHECK (price_minor > 0),
    currency VARCHAR(3) NOT NULL CHECK (currency IN ('NGN', 'USD')),
    stock INTEGER CHECK (stock IS NULL OR stock >= 0),
    images JSONB NOT NULL DEFAULT '[]',
    active BOOLEAN NOT NULL DEFAULT false,
    sold INTEGER NOT NULL DEFAULT 0,
    deleted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS marketplace_offers_vendor ON marketplace_offers (vendor_id, updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS marketplace_offers_live ON marketplace_offers (created_at DESC) WHERE active AND deleted_at IS NULL',

  // Orders: what was bought (copied, so editing the offer never changes it),
  // where it is, and where the held money went.
  `CREATE TABLE IF NOT EXISTS marketplace_orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reference VARCHAR(16) NOT NULL UNIQUE,
    buyer_id INTEGER NOT NULL,
    vendor_id UUID NOT NULL REFERENCES marketplace_vendors(id),
    seller_id INTEGER NOT NULL,
    offer_id UUID NOT NULL REFERENCES marketplace_offers(id),
    offer_title VARCHAR(120) NOT NULL,
    offer_type VARCHAR(10) NOT NULL,
    offer_image TEXT,
    currency VARCHAR(3) NOT NULL CHECK (currency IN ('NGN', 'USD')),
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_minor BIGINT NOT NULL,
    gross_minor BIGINT NOT NULL CHECK (gross_minor > 0),
    commission_percent NUMERIC(5, 2) NOT NULL,
    stage VARCHAR(12) NOT NULL CHECK (stage IN
      ('to_deliver', 'shipped', 'delivered', 'problem', 'with_hallos', 'complete', 'cancelled', 'refunded')),
    checkout_key VARCHAR(100) NOT NULL,
    deliver_by TIMESTAMPTZ,
    shipped_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    confirm_by TIMESTAMPTZ,
    tracking VARCHAR(80),
    seller_note TEXT,
    download_url TEXT,
    download_opens INTEGER NOT NULL DEFAULT 0,
    download_last_opened_at TIMESTAMPTZ,
    problem_reason VARCHAR(20),
    problem_opened_at TIMESTAMPTZ,
    reply_by TIMESTAMPTZ,
    review_stars SMALLINT CHECK (review_stars IS NULL OR review_stars BETWEEN 1 AND 5),
    review_tags JSONB NOT NULL DEFAULT '[]',
    review_comment TEXT,
    reviewed_at TIMESTAMPTZ,
    hallos_reason VARCHAR(10) CHECK (hallos_reason IS NULL OR hallos_reason IN ('problem', 'no_answer')),
    sent_to_hallos_at TIMESTAMPTZ,
    escrow_state VARCHAR(10) NOT NULL DEFAULT 'held' CHECK (escrow_state IN ('held', 'released', 'refunded', 'split')),
    fee_minor BIGINT NOT NULL DEFAULT 0,
    released_minor BIGINT NOT NULL DEFAULT 0,
    refunded_minor BIGINT NOT NULL DEFAULT 0,
    settled_at TIMESTAMPTZ,
    decision_outcome VARCHAR(8) CHECK (decision_outcome IS NULL OR decision_outcome IN ('release', 'refund', 'split')),
    decision_note TEXT,
    decided_by INTEGER,
    decided_at TIMESTAMPTZ,
    cancel_reason TEXT,
    late_notified_at TIMESTAMPTZ,
    reminders_sent SMALLINT NOT NULL DEFAULT 0,
    last_reminded_at TIMESTAMPTZ,
    paid_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  // The same checkout sent twice (a retry) finds the first order instead of paying again.
  'CREATE UNIQUE INDEX IF NOT EXISTS marketplace_orders_checkout ON marketplace_orders (buyer_id, checkout_key)',
  'CREATE INDEX IF NOT EXISTS marketplace_orders_buyer ON marketplace_orders (buyer_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS marketplace_orders_vendor ON marketplace_orders (vendor_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS marketplace_orders_open ON marketplace_orders (stage, confirm_by, reply_by, deliver_by) WHERE escrow_state = \'held\'',

  // Both sides of a problem, and Hallos's notes.
  `CREATE TABLE IF NOT EXISTS marketplace_order_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES marketplace_orders(id) ON DELETE CASCADE,
    sender VARCHAR(6) NOT NULL CHECK (sender IN ('buyer', 'seller', 'hallos')),
    user_id INTEGER,
    text TEXT NOT NULL,
    photos JSONB NOT NULL DEFAULT '[]',
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS marketplace_order_messages_order ON marketplace_order_messages (order_id, created_at)',

  // What happened to an order, oldest first: the buyer's updates and the staff's proof.
  `CREATE TABLE IF NOT EXISTS marketplace_order_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES marketplace_orders(id) ON DELETE CASCADE,
    kind VARCHAR(16) NOT NULL,
    text VARCHAR(300) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS marketplace_order_events_order ON marketplace_order_events (order_id, created_at)',

  // Every movement of an order's money, once each (the reference is the wallet
  // ledger's). A daily check matches held money to open orders.
  `CREATE TABLE IF NOT EXISTS marketplace_money (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES marketplace_orders(id),
    kind VARCHAR(8) NOT NULL CHECK (kind IN ('hold', 'release', 'fee', 'refund')),
    user_id INTEGER,
    amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
    currency VARCHAR(3) NOT NULL,
    reference VARCHAR(80) NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS marketplace_money_order ON marketplace_money (order_id)',
];

let ready = false;

async function ensureTables() {
  try {
    for (const statement of STATEMENTS) await sequelize.query(statement);
    ready = true;
    console.log('✅ Marketplace ready');
  } catch (error) {
    console.error('⚠️ Marketplace setup failed; it stays unavailable, everything else is unaffected:', error.message);
  }
}

module.exports = { ensureTables, isReady: () => ready };
