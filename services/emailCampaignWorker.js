const sequelize = require('../config/db');
const EmailCampaign = require('../models/EmailCampaign');
const campaignService = require('./emailCampaignService');
const { sendCampaignMail } = require('./emailCampaignMailer');
const mailTransport = require('./mailTransport');
const smtpUsage = require('./smtpUsage');
const { renderCampaignEmail } = require('../utils/campaignEmail');
const { isTrackingEnabled, markCampaignTracked } = require('./emailTrackingService');

const TICK_MS = 10 * 1000;
const BATCH_SIZE = 20;
const MAX_ATTEMPTS = 3;
const STUCK_AFTER_MINUTES = 5;
const RATE_LIMIT_PAUSE_MS = 15 * 60 * 1000;
const OUTAGE_PAUSE_MS = 5 * 60 * 1000;
const OUTAGE_CODES = ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ECONNRESET', 'EAUTH', 'EPROVIDER'];
/** A paced batch must finish well inside STUCK_AFTER_MINUTES, or its rows would be handed out twice. */
const MAX_BATCH_MS = 2 * 60 * 1000;

const SMTP_LIMIT = /rate.?limit|throttl|sending (limit|quota)|(limit|quota) (has been |was )?(exceeded|reached)|exceed\w* .{0,40}(limit|rate)|too many (messages|e-?mails|mails|connections|recipients|requests)/i;
const SMTP_MAILBOX_FULL = /mailbox (is )?full|over ?quota|quota exceeded|insufficient (system )?storage|\b[45]\.2\.[12]\b/i;
const SMTP_ACCOUNT_PROBLEM = /relay(ing)? (access )?denied|not owned|sender (address )?rejected|authentication required/i;
const SMTP_BLOCKED = /spam|blocked|black.?list|suspended|reputation|abuse|policy/i;

const sendDelayMs = () => parseInt(process.env.EMAIL_CAMPAIGN_DELAY_MS, 10) || 100;

let timer = null;
let running = false;
let pausedUntil = 0;
let nextSendAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * SMTP problems with our account (limit, bad login, rejected sender, flagged as spam) pause sending so
 * recipients stay pending, e.g. until MAIL_PROVIDER is switched. Only a bad recipient is failed.
 */
const classifySmtpError = (error) => {
  const text = `${error.response || ''} ${error.message || ''}`;
  const code = error.responseCode;
  const aboutRecipient = error.command === 'RCPT TO';
  const temporary = code >= 400 && code < 500;
  if (aboutRecipient && SMTP_MAILBOX_FULL.test(text)) return temporary ? 'transient' : 'permanent';
  if (SMTP_LIMIT.test(text) || code === 421) return 'rate_limit';
  if (OUTAGE_CODES.includes(error.code) || error.code === 'ETLS') return 'outage';
  if (error.command === 'MAIL FROM' || SMTP_ACCOUNT_PROBLEM.test(text)) return 'outage';
  if (!aboutRecipient && code >= 400 && SMTP_BLOCKED.test(text)) return 'outage';
  if (temporary) return 'transient';
  if (code >= 500 || error.code === 'EENVELOPE' || error.code === 'EMESSAGE') return 'permanent';
  return 'transient';
};

/** rate_limit and outage pause the whole worker; permanent fails one recipient; transient retries it. */
const classifyError = (error) => {
  if (error.provider === 'smtp') return classifySmtpError(error);
  const text = `${error.response || ''} ${error.message || ''}`;
  const code = error.responseCode;
  if (/rate|limit|quota|credit|too many|exceed/i.test(text) && (!code || code >= 400)) return 'rate_limit';
  if (OUTAGE_CODES.includes(error.code)) return 'outage';
  if (code >= 500 || error.code === 'EENVELOPE' || error.code === 'EMESSAGE') return 'permanent';
  return 'transient';
};

const truncate = (text, length = 500) => String(text || '').slice(0, length);

const query = (sql, replacements) => sequelize.query(sql, { replacements });

const promoteScheduled = () =>
  query(
    `UPDATE email_campaigns SET status = 'sending', started_at = NOW(), updated_at = NOW()
     WHERE status = 'scheduled' AND scheduled_for <= NOW()`
  );

const recoverStuck = () =>
  query(
    `UPDATE email_campaign_recipients SET status = 'pending', updated_at = NOW()
     WHERE status = 'sending' AND updated_at < NOW() - (:minutes || ' minutes')::interval`,
    { minutes: String(STUCK_AFTER_MINUTES) }
  );

const claimBatch = async (campaignId, size) => {
  const [rows] = await query(
    `UPDATE email_campaign_recipients SET status = 'sending', updated_at = NOW()
     WHERE id IN (
       SELECT id FROM email_campaign_recipients
       WHERE campaign_id = :campaignId AND status = 'pending'
       ORDER BY created_at, id LIMIT :size FOR UPDATE SKIP LOCKED
     )
     RETURNING id, email, attempts, user_id AS "userId", first_name AS "firstName", last_name AS "lastName"`,
    { campaignId, size }
  );
  return rows;
};

const getSuppressed = async (emails) => {
  if (!emails.length) return new Set();
  const [rows] = await query('SELECT email FROM email_suppressions WHERE email IN (:emails)', { emails });
  return new Set(rows.map((r) => r.email));
};

const markRecipient = (id, fields) => {
  const sets = Object.keys(fields).map((key) => `${key} = :${key}`).join(', ');
  return query(`UPDATE email_campaign_recipients SET ${sets}, updated_at = NOW() WHERE id = :id`, { id, ...fields });
};

const requeue = (ids) =>
  ids.length
    ? query(`UPDATE email_campaign_recipients SET status = 'pending', updated_at = NOW() WHERE id IN (:ids)`, { ids })
    : Promise.resolve();

const finalizeIfDone = async (campaignId) => {
  await query(
    `UPDATE email_campaigns SET status = 'completed', completed_at = NOW(), updated_at = NOW()
     WHERE id = :campaignId AND status = 'sending'
       AND NOT EXISTS (SELECT 1 FROM email_campaign_recipients
                       WHERE campaign_id = :campaignId AND status IN ('pending', 'sending'))`,
    { campaignId }
  );
};

const campaignIsSending = async (campaignId) => {
  const campaign = await EmailCampaign.findByPk(campaignId, { attributes: ['status'] });
  return Boolean(campaign) && campaign.status === 'sending';
};

const processBatch = async (campaign, batch, paceMs = 0) => {
  await markCampaignTracked(campaign.id);
  const suppressed = await getSuppressed(batch.map((r) => r.email));

  for (let i = 0; i < batch.length; i += 1) {
    const recipient = batch[i];

    if (paceMs) await sleep(Math.max(nextSendAt - Date.now(), 0));

    if (!(await campaignIsSending(campaign.id))) {
      await requeue(batch.slice(i).map((r) => r.id));
      return;
    }

    if (suppressed.has(recipient.email)) {
      await markRecipient(recipient.id, { status: 'skipped', error: 'Unsubscribed' });
      continue;
    }

    if (paceMs) nextSendAt = Date.now() + paceMs;

    try {
      const tracking = isTrackingEnabled() ? { campaignId: campaign.id, recipientId: recipient.id } : undefined;
      const rendered = renderCampaignEmail(campaign, recipient, { tracking });
      const info = await sendCampaignMail({ to: recipient.email, ...rendered, recipientId: recipient.id });
      if (info.rejected && info.rejected.length) {
        throw Object.assign(new Error(`Address rejected by mail server: ${info.rejected.join(', ')}`), { code: 'EENVELOPE' });
      }
      await markRecipient(recipient.id, {
        status: 'sent',
        sent_at: new Date(),
        message_id: truncate(info.messageId, 255),
        attempts: recipient.attempts + 1,
        error: null
      });
    } catch (error) {
      const kind = classifyError(error);

      if (kind === 'rate_limit' || kind === 'outage') {
        pausedUntil = Date.now() + (kind === 'rate_limit' ? RATE_LIMIT_PAUSE_MS : OUTAGE_PAUSE_MS);
        console.warn(`[EmailCampaign] ${kind} from mail server, pausing sends until ${new Date(pausedUntil).toISOString()}: ${error.message}`);
        await markRecipient(recipient.id, { error: truncate(error.message) });
        await requeue(batch.slice(i).map((r) => r.id));
        return;
      }

      const attempts = recipient.attempts + 1;
      if (kind === 'permanent' || attempts >= MAX_ATTEMPTS) {
        await markRecipient(recipient.id, { status: 'failed', attempts, error: truncate(error.message) });
      } else {
        await markRecipient(recipient.id, { status: 'pending', attempts, error: truncate(error.message) });
      }
    }

    await sleep(sendDelayMs());
  }
};

const tick = async () => {
  if (running || Date.now() < pausedUntil) return;
  running = true;
  try {
    await promoteScheduled();
    await recoverStuck();

    const campaign = await EmailCampaign.findOne({ where: { status: 'sending' }, order: [['startedAt', 'ASC']] });
    if (!campaign) return;

    const limit = mailTransport.hourlyLimit();
    const paceMs = limit ? Math.ceil((60 * 60 * 1000) / limit) : 0;
    let size = BATCH_SIZE;
    if (limit) {
      const remaining = limit - (await smtpUsage.sentLastHour());
      if (remaining <= 0) return;
      size = Math.min(BATCH_SIZE, remaining, Math.max(Math.floor(MAX_BATCH_MS / paceMs), 1));
    }

    const batch = await claimBatch(campaign.id, size);
    if (!batch.length) {
      await finalizeIfDone(campaign.id);
      return;
    }

    await processBatch(campaign, batch, paceMs);
    await finalizeIfDone(campaign.id);
  } catch (error) {
    console.error('[EmailCampaign] Worker tick failed:', error.message);
  } finally {
    running = false;
  }
};

const start = () => {
  if (timer) return;
  if (String(process.env.EMAIL_CAMPAIGN_WORKER).toLowerCase() === 'off') {
    console.log('[EmailCampaign] Worker disabled via EMAIL_CAMPAIGN_WORKER=off');
    return;
  }
  timer = setInterval(tick, TICK_MS);
  timer.unref();
  console.log(`✅ Email campaign worker started (tick ${TICK_MS / 1000}s)`);
};

const stop = () => {
  if (timer) clearInterval(timer);
  timer = null;
};

module.exports = { start, stop, tick, classifyError };
