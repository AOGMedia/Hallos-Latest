const sequelize = require('../../config/db');

// Postgres version of the two tables in Scaloo's quickstart. Ids are VARCHAR(64) because their ids are
// UUIDs, not 26-character ULIDs. user_id is Hallos's own link to the matched account, with no foreign
// key so removing a user never blocks, or silently removes, what was reported.
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS scaloo_leads (
     lead_id VARCHAR(64) PRIMARY KEY,
     sl_cid VARCHAR(64) NOT NULL,
     campaign_id VARCHAR(64),
     cycle_id VARCHAR(64),
     submitted_at TIMESTAMPTZ,
     full_name VARCHAR(200),
     first_name VARCHAR(100),
     whatsapp_number VARCHAR(20),
     email VARCHAR(255),
     business_type VARCHAR(200),
     city VARCHAR(100),
     state VARCHAR(100),
     answers JSONB NOT NULL DEFAULT '[]'::jsonb,
     user_id INTEGER,
     received_at TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()
   )`,
  'CREATE INDEX IF NOT EXISTS ix_scaloo_leads_whatsapp ON scaloo_leads (whatsapp_number)',
  'CREATE INDEX IF NOT EXISTS ix_scaloo_leads_email ON scaloo_leads (email)',
  'CREATE INDEX IF NOT EXISTS ix_scaloo_leads_sl_cid ON scaloo_leads (sl_cid)',
  'CREATE INDEX IF NOT EXISTS ix_scaloo_leads_user ON scaloo_leads (user_id)',
  `CREATE TABLE IF NOT EXISTS scaloo_leads_milestones (
     id BIGSERIAL PRIMARY KEY,
     lead_id VARCHAR(64) NOT NULL REFERENCES scaloo_leads (lead_id),
     sl_cid VARCHAR(64) NOT NULL,
     event_name VARCHAR(32) NOT NULL,
     happened_at TIMESTAMPTZ(3) NOT NULL,
     recorded_at TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
     proof_ref VARCHAR(128) NOT NULL,
     amount BIGINT,
     currency CHAR(3),
     CONSTRAINT uq_scaloo_lead_event UNIQUE (lead_id, event_name)
   )`,
  'CREATE INDEX IF NOT EXISTS ix_scaloo_ms_lead ON scaloo_leads_milestones (lead_id)',
  // When Scaloo accepted the milestone, and when we last tried to send it.
  'ALTER TABLE scaloo_leads_milestones ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ(3)',
  'ALTER TABLE scaloo_leads_milestones ADD COLUMN IF NOT EXISTS send_attempted_at TIMESTAMPTZ(3)',
  'CREATE INDEX IF NOT EXISTS ix_scaloo_ms_unsent ON scaloo_leads_milestones (send_attempted_at) WHERE sent_at IS NULL'
];

/** Creates the tables at boot (Render never runs migrations). Never throws. */
async function ensureTables() {
  try {
    for (const statement of STATEMENTS) await sequelize.query(statement);
    return true;
  } catch (error) {
    console.error('⚠️ Scaloo connector tables could not be created:', error.message);
    return false;
  }
}

module.exports = { ensureTables, STATEMENTS };
