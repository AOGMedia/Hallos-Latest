const sequelize = require('../config/db');

/**
 * Storage for the multi-gateway payment layer (Whop alongside Paystack and
 * Stripe). Runs on boot like the other ensure* helpers (Render never runs
 * migrations): every statement can run again safely and this never throws.
 *
 *  - 'whop' added to the gateway enums of purchases, payouts and the wallet
 *    ledger. ALTER TYPE … ADD VALUE can't run in a transaction, so each runs
 *    on its own, and only if the type exists (a new database gets it from the model).
 *  - payment_attempts: every checkout from the moment it opens, for every
 *    gateway. For Whop it's the source of truth between "Pay" and "paid"
 *    (amounts and what to settle are read from here, never from the gateway's
 *    metadata). For all gateways it feeds the conversion analytics.
 *  - payment_webhook_events: each delivery seen, so retries and duplicates are
 *    handled exactly once and failures stay visible.
 *  - payment_gateway_selection(+_changes): which gateway serves each currency
 *    and pays out withdrawals, with an audit trail.
 *  - payment_disputes: chargebacks reported by a gateway.
 *
 * If this fails, Whop stays unavailable and Paystack/Stripe work exactly as before.
 */
const ENUM_TYPES = ['enum_purchases_payment_gateway', 'enum_payouts_payment_gateway', 'enum_financial_transactions_gateway'];

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS payment_attempts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reference VARCHAR(255) NOT NULL,
    gateway VARCHAR(20) NOT NULL,
    mode VARCHAR(10) NOT NULL DEFAULT 'live',
    kind VARCHAR(30) NOT NULL,
    user_id INTEGER,
    content_type VARCHAR(40),
    content_id VARCHAR(64),
    title VARCHAR(255),
    currency VARCHAR(3) NOT NULL,
    amount_minor BIGINT NOT NULL,
    buyer_fee_minor BIGINT NOT NULL DEFAULT 0,
    charge_minor BIGINT NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'initiated',
    provider_checkout_id VARCHAR(255),
    provider_payment_id VARCHAR(255),
    provider_fee_minor BIGINT,
    failure_code VARCHAR(120),
    failure_message TEXT,
    settled_via VARCHAR(16),
    failover_from VARCHAR(20),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    checks INTEGER NOT NULL DEFAULT 0,
    last_checked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    redirected_at TIMESTAMPTZ,
    succeeded_at TIMESTAMPTZ
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS payment_attempts_reference ON payment_attempts (reference)',
  'CREATE INDEX IF NOT EXISTS payment_attempts_gateway_status ON payment_attempts (gateway, status, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS payment_attempts_created ON payment_attempts (created_at DESC)',
  'CREATE INDEX IF NOT EXISTS payment_attempts_provider_payment ON payment_attempts (provider_payment_id) WHERE provider_payment_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS payment_attempts_provider_checkout ON payment_attempts (provider_checkout_id) WHERE provider_checkout_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS payment_attempts_user ON payment_attempts (user_id, created_at DESC)',
  `CREATE TABLE IF NOT EXISTS payment_webhook_events (
    id BIGSERIAL PRIMARY KEY,
    provider VARCHAR(20) NOT NULL,
    event_id VARCHAR(255) NOT NULL,
    type VARCHAR(80) NOT NULL,
    mode VARCHAR(10) NOT NULL DEFAULT 'live',
    resource_id VARCHAR(255),
    received_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at TIMESTAMPTZ,
    outcome VARCHAR(40),
    error TEXT,
    deliveries INTEGER NOT NULL DEFAULT 1
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS payment_webhook_events_unique ON payment_webhook_events (provider, event_id)',
  'CREATE INDEX IF NOT EXISTS payment_webhook_events_received ON payment_webhook_events (provider, received_at DESC)',
  `CREATE TABLE IF NOT EXISTS payment_gateway_selection (
    key VARCHAR(40) PRIMARY KEY,
    value VARCHAR(20) NOT NULL,
    updated_by INTEGER,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS payment_gateway_selection_changes (
    id BIGSERIAL PRIMARY KEY,
    key VARCHAR(40) NOT NULL,
    from_value VARCHAR(20),
    to_value VARCHAR(20) NOT NULL,
    note TEXT,
    changed_by INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS payment_gateway_selection_changes_created ON payment_gateway_selection_changes (created_at DESC)',
  `CREATE TABLE IF NOT EXISTS payment_disputes (
    id VARCHAR(255) PRIMARY KEY,
    provider VARCHAR(20) NOT NULL,
    mode VARCHAR(10) NOT NULL DEFAULT 'live',
    provider_payment_id VARCHAR(255),
    reference VARCHAR(255),
    status VARCHAR(40) NOT NULL,
    reason VARCHAR(80),
    amount_minor BIGINT,
    currency VARCHAR(3),
    fee_charged BOOLEAN NOT NULL DEFAULT false,
    evidence_due_at TIMESTAMPTZ,
    access_paused BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    closed_at TIMESTAMPTZ
  )`,
  'CREATE INDEX IF NOT EXISTS payment_disputes_status ON payment_disputes (status, evidence_due_at)',
  'CREATE INDEX IF NOT EXISTS payment_disputes_reference ON payment_disputes (reference)',
];

let ready = false;

async function addEnumValues() {
  for (const type of ENUM_TYPES) {
    const [[row]] = await sequelize.query(`SELECT to_regtype(:type) IS NOT NULL AS present`, { replacements: { type } });
    if (!row?.present) continue;
    await sequelize.query(`ALTER TYPE "${type}" ADD VALUE IF NOT EXISTS 'whop'`);
  }
}

async function ensurePaymentGateways() {
  try {
    await addEnumValues();
    for (const statement of STATEMENTS) {
      await sequelize.query(statement);
    }
    ready = true;
    await require('../services/gatewaySelectionService').start();
    console.log('✅ Payment gateways ready (Paystack, Stripe, Whop)');
  } catch (error) {
    console.error('⚠️ Payment gateway setup failed; Whop stays off, Paystack and Stripe are unaffected:', error.message);
  }
}

module.exports = { ensurePaymentGateways, isPaymentGatewaysReady: () => ready, ENUM_TYPES };
