/**
 * Records the three campaign milestones from data Hallos already holds, so no signup, content or
 * checkout code is touched. Every few minutes it (1) links each new lead to an account by email or
 * phone, then (2) writes the first signup, first piece of content and first confirmed payment with
 * their real dates. The unique (lead, event) key makes every run safe to repeat.
 *
 * Only new users count, once: someone who already had an account when their lead arrived earns
 * nothing, and a person sent under several lead ids is counted under the earliest one.
 *
 *   creator_signed_up  the matched account's creation          proof_ref: user id
 *   course_created     first live class, series, video (ready)  proof_ref: "<type>:<id>"
 *                      or freebie the account created
 *   payment_collected  first completed, paid, not refunded      proof_ref: gateway reference
 *                      purchase of their content by someone
 *                      else (amount in kobo/cents)
 */
const { QueryTypes } = require('sequelize');
const sequelize = require('../../config/db');
const { getCipher, disabledReason } = require('./cipher');

const EVERY_MS = 5 * 60 * 1000;
const SOON_MS = 2000;

let timer = null;
let soon = null;
let running = false;
let again = false;

const tableExists = async (name) => {
  const [row] = await sequelize.query('SELECT to_regclass(:name) IS NOT NULL AS ok', { replacements: { name }, type: QueryTypes.SELECT });
  return row.ok;
};

const MATCH_ACCOUNTS = `
  WITH users AS (
    SELECT id, lower(trim(email)) AS email, "createdAt" AS created_at,
           CASE WHEN length(regexp_replace(coalesce(phone_number, ''), '\\D', '', 'g')) >= 10
                THEN right(regexp_replace(phone_number, '\\D', '', 'g'), 10) END AS tail
    FROM "Users"
  ), pending AS (
    SELECT lead_id, email, LEAST(submitted_at, received_at) AS arrived,
           CASE WHEN length(regexp_replace(coalesce(whatsapp_number, ''), '\\D', '', 'g')) >= 10
                THEN right(regexp_replace(whatsapp_number, '\\D', '', 'g'), 10) END AS tail
    FROM scaloo_leads WHERE user_id IS NULL
  ), hits AS (
    SELECT p.lead_id, u.id, u.created_at, u.created_at >= p.arrived AS new_account, 1 AS rank FROM pending p JOIN users u ON p.email IS NOT NULL AND u.email = p.email
    UNION ALL
    SELECT p.lead_id, u.id, u.created_at, u.created_at >= p.arrived, 2 FROM pending p JOIN users u ON p.tail IS NOT NULL AND u.tail = p.tail
  ), best AS (
    -- an account older than the lead wins, so an existing user is never taken for a new one
    SELECT DISTINCT ON (lead_id) lead_id, id FROM hits ORDER BY lead_id, new_account, rank, created_at
  )
  UPDATE scaloo_leads l SET user_id = best.id FROM best WHERE l.lead_id = best.lead_id AND l.user_id IS NULL`;

/** May lead `l` be credited with this event? */
const counts = (event) => `
  EXISTS (SELECT 1 FROM "Users" a WHERE a.id = l.user_id AND a."createdAt" >= LEAST(l.submitted_at, l.received_at))
  AND NOT EXISTS (SELECT 1 FROM scaloo_leads e WHERE e.user_id = l.user_id AND (e.received_at, e.lead_id) < (l.received_at, l.lead_id))
  AND NOT EXISTS (SELECT 1 FROM scaloo_leads_milestones x JOIN scaloo_leads o ON o.lead_id = x.lead_id
                  WHERE o.user_id = l.user_id AND x.event_name = '${event}')`;

const SIGNED_UP = `
  INSERT INTO scaloo_leads_milestones (lead_id, sl_cid, event_name, happened_at, proof_ref)
  SELECT l.lead_id, l.sl_cid, 'creator_signed_up', u."createdAt", u.id::text
  FROM scaloo_leads l JOIN "Users" u ON u.id = l.user_id
  WHERE ${counts('creator_signed_up')}
  ON CONFLICT (lead_id, event_name) DO NOTHING`;

const COURSE_CREATED = `
  WITH content AS (
    SELECT user_id, created_at, 'live_class:' || id::text AS proof FROM live_classes
    UNION ALL SELECT user_id, created_at, 'live_series:' || id::text FROM live_series
    UNION ALL SELECT user_id, created_at, 'video:' || id::text FROM videos WHERE status::text = 'ready'
    UNION ALL SELECT user_id, created_at, 'freebie:' || id::text FROM freebies
  )
  INSERT INTO scaloo_leads_milestones (lead_id, sl_cid, event_name, happened_at, proof_ref)
  SELECT DISTINCT ON (l.lead_id) l.lead_id, l.sl_cid, 'course_created', c.created_at, c.proof
  FROM scaloo_leads l JOIN content c ON c.user_id = l.user_id
  WHERE ${counts('course_created')}
  ORDER BY l.lead_id, c.created_at
  ON CONFLICT (lead_id, event_name) DO NOTHING`;

const paymentCollected = ({ refunds, testAccounts, testPayments }) => `
  WITH owned AS (
    SELECT 'live_class' AS content_type, id, user_id AS owner FROM live_classes
    UNION ALL SELECT 'live_series', id, user_id FROM live_series
    UNION ALL SELECT 'video', id, user_id FROM videos
    UNION ALL SELECT 'freebie', id, user_id FROM freebies
  )
  INSERT INTO scaloo_leads_milestones (lead_id, sl_cid, event_name, happened_at, proof_ref, amount, currency)
  SELECT DISTINCT ON (l.lead_id) l.lead_id, l.sl_cid, 'payment_collected', p.created_at,
         left(coalesce(nullif(p.payment_reference, ''), p.id::text), 128),
         round(p.amount * 100)::bigint, upper(p.currency)
  FROM scaloo_leads l
  JOIN owned o ON o.owner = l.user_id
  JOIN purchases p ON p.content_type::text = o.content_type AND p.content_id = o.id
  WHERE ${counts('payment_collected')}
    AND p.payment_status::text = 'completed' AND p.amount > 0 AND length(p.currency) = 3
    AND p.user_id <> o.owner
    ${refunds ? "AND NOT EXISTS (SELECT 1 FROM payment_refunds r WHERE r.payment_reference = p.payment_reference AND r.status <> 'failed')" : ''}
    ${testAccounts ? 'AND p.user_id NOT IN (SELECT user_id FROM payment_test_accounts)' : ''}
    ${testPayments ? 'AND NOT EXISTS (SELECT 1 FROM test_payments t WHERE t.reference = p.payment_reference)' : ''}
  ORDER BY l.lead_id, p.created_at
  ON CONFLICT (lead_id, event_name) DO NOTHING`;

const affected = ([, meta]) => (meta && (meta.rowCount ?? meta)) || 0;

/** One pass. Returns how many milestones were newly recorded. */
async function runOnce() {
  await sequelize.query(MATCH_ACCOUNTS);
  let recorded = affected(await sequelize.query(SIGNED_UP));
  recorded += affected(await sequelize.query(COURSE_CREATED));

  const options = {
    refunds: await tableExists('payment_refunds'),
    testAccounts: await tableExists('payment_test_accounts'),
    testPayments: await tableExists('test_payments')
  };
  recorded += affected(await sequelize.query(paymentCollected(options)));
  return Number(recorded) || 0;
}

async function guardedRun() {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    const recorded = await runOnce();
    if (recorded) console.log(`[Scaloo] recorded ${recorded} new milestone(s)`);
    // Only the started job sends, so tests and one-off scripts never post to Scaloo.
    if (timer) await require('./push').pushOnce();
  } catch (error) {
    console.error('[Scaloo] milestone run failed:', error.message);
  } finally {
    running = false;
    if (again) {
      again = false;
      runSoon();
    }
  }
}

/** A new lead has just arrived: match it now instead of waiting for the next scheduled pass. */
function runSoon() {
  if (soon) return;
  soon = setTimeout(() => {
    soon = null;
    guardedRun();
  }, SOON_MS);
  soon.unref();
}

function start() {
  if (timer) return;
  if (!getCipher()) {
    console.warn(`⚠️ Scaloo connector is off: ${disabledReason()}`);
    return;
  }
  timer = setInterval(guardedRun, EVERY_MS);
  timer.unref();
  runSoon();
  console.log('✅ Scaloo connector on (/v1/leads, /v1/leads/status)');
}

function stop() {
  if (timer) clearInterval(timer);
  if (soon) clearTimeout(soon);
  timer = null;
  soon = null;
}

module.exports = { start, stop, runOnce, runSoon };
