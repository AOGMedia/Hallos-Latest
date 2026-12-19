/**
 * Sends each recorded milestone to Scaloo, sealed like every other message: one request per lead,
 * carrying that lead's unsent events. A milestone counts as sent only once they answer 2xx, so anything
 * refused or lost is tried again on the next pass. Only the HTTP status is ever logged.
 */
const { QueryTypes } = require('sequelize');
const sequelize = require('../../config/db');
const { getOutboundCipher } = require('./cipher');
const { toEvent } = require('./leads');

const DEFAULT_URL = 'https://app.usescaloo.com/api/public/attribution/direct';
const BATCH = 200;
const TIMEOUT_MS = 10000;
const GIVE_UP_AFTER = 5; // failures in a row: they are probably down, so wait for the next pass

const UNSENT = `
  SELECT m.id, m.lead_id, l.sl_cid, m.event_name, m.happened_at, m.proof_ref, m.amount, m.currency
  FROM scaloo_leads_milestones m JOIN scaloo_leads l ON l.lead_id = m.lead_id
  WHERE m.sent_at IS NULL
  ORDER BY m.send_attempted_at NULLS FIRST, m.id
  LIMIT ${BATCH}`;

const mark = (column, ids) =>
  sequelize.query(`UPDATE scaloo_leads_milestones SET ${column} = NOW() WHERE id IN (:ids)`, { replacements: { ids } });

/** Their endpoint wants to know which site is calling, in the clear beside the sealed message. */
const seal = (cipher, message) => {
  const site = String(process.env.SCALOO_SITE || '').trim();
  return { ...(site ? { site } : {}), ...cipher.encrypt(message) };
};

async function deliver(cipher, message) {
  try {
    const response = await fetch(process.env.SCALOO_EVENTS_URL || DEFAULT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(seal(cipher, message)),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    return response.ok ? null : `HTTP ${response.status}`;
  } catch (error) {
    return error.name;
  }
}

/** One pass. Returns how many milestones Scaloo accepted. */
async function pushOnce() {
  const cipher = getOutboundCipher();
  if (!cipher) return 0;

  const rows = await sequelize.query(UNSENT, { type: QueryTypes.SELECT });
  const byLead = new Map();
  for (const row of rows) byLead.set(row.lead_id, [...(byLead.get(row.lead_id) || []), row]);

  let sent = 0;
  let failures = 0;
  let reason = null;
  for (const [leadId, events] of byLead) {
    const ids = events.map((event) => event.id);
    await mark('send_attempted_at', ids);
    const failure = await deliver(cipher, { lead_id: leadId, sl_cid: events[0].sl_cid || null, events: events.map(toEvent) });
    if (failure) {
      reason = failure;
      failures += 1;
      if (failures >= GIVE_UP_AFTER) break;
      continue;
    }
    failures = 0;
    await mark('sent_at', ids);
    sent += ids.length;
  }

  if (sent) console.log(`[Scaloo] sent ${sent} milestone(s)`);
  if (reason) console.warn(`[Scaloo] some milestones were not accepted (${reason}), will retry`);
  return sent;
}

module.exports = { pushOnce, DEFAULT_URL };
