const { QueryTypes } = require('sequelize');
const sequelize = require('../../config/db');
const { extractLead, bad } = require('./leadFields');

const MAX_BATCH = 500;
const MILESTONES = ['creator_signed_up', 'course_created', 'payment_collected'];

/** Stores a lead. Scaloo may retry, so a lead we already hold is "duplicate", never an error. */
async function saveLead(input) {
  const lead = extractLead(input);
  const [rows] = await sequelize.query(
    `INSERT INTO scaloo_leads
       (lead_id, sl_cid, campaign_id, cycle_id, submitted_at, full_name, first_name, whatsapp_number, email,
        business_type, city, state, answers)
     VALUES (:leadId, :slCid, :campaignId, :cycleId, :submittedAt, :fullName, :firstName, :whatsappNumber, :email,
        :businessType, :city, :state, CAST(:answers AS JSONB))
     ON CONFLICT (lead_id) DO NOTHING
     RETURNING lead_id`,
    { replacements: { ...lead, answers: JSON.stringify(lead.answers) } }
  );
  return { lead_id: lead.leadId, status: rows.length ? 'accepted' : 'duplicate' };
}

/** Milestones for up to 500 leads. An unknown id is `found: false`; it never fails the batch. */
/** A milestone row as Scaloo reads it, both in a status reply and when we send it to them. */
const toEvent = (row) => ({
  event_id: String(row.id),
  type: row.event_name,
  occurred_at: new Date(row.happened_at).toISOString(),
  proof_ref: row.proof_ref,
  ...(row.event_name === 'payment_collected' ? { value: Number(row.amount), currency: row.currency } : {})
});

async function leadStatus({ lead_ids: ids } = {}) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_BATCH || ids.some((id) => typeof id !== 'string' || !id)) {
    throw bad(`lead_ids must contain 1 to ${MAX_BATCH} ids`);
  }

  const leads = await sequelize.query('SELECT lead_id, sl_cid FROM scaloo_leads WHERE lead_id IN (:ids)', {
    replacements: { ids },
    type: QueryTypes.SELECT
  });
  const rows = await sequelize.query(
    `SELECT id, lead_id, event_name, happened_at, proof_ref, amount, currency
     FROM scaloo_leads_milestones WHERE lead_id IN (:ids) ORDER BY id`,
    { replacements: { ids }, type: QueryTypes.SELECT }
  );

  const eventsByLead = {};
  for (const row of rows) {
    (eventsByLead[row.lead_id] = eventsByLead[row.lead_id] || []).push(toEvent(row));
  }

  const known = new Map(leads.map((lead) => [lead.lead_id, lead.sl_cid]));
  return {
    results: ids.map((id) =>
      known.has(id)
        ? { lead_id: id, found: true, sl_cid: known.get(id) || null, events: eventsByLead[id] || [] }
        : { lead_id: id, found: false }
    )
  };
}

module.exports = { saveLead, leadStatus, toEvent, MAX_BATCH, MILESTONES };
