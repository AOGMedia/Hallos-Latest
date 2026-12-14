const { QueryTypes } = require('sequelize');
const sequelize = require('../../config/db');
const transporter = require('../../services/mailTransport');

/**
 * Emails to hosts about their quiz classes. Sent after the change is saved, and
 * never allowed to fail the request: a lost email is logged, nothing else.
 */
const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Where the host manages one quiz class on the website. */
const manageUrl = (episodeId) => `${process.env.CLIENT_URL || 'https://hallos.net'}/quiz-classes/studio/${episodeId}`;

const formatMoney = (amount, currency) =>
  `${currency === 'USD' ? '$' : '₦'}${Number(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function layout({ firstname, heading, paragraphs, items = [], actionLabel, actionUrl }) {
  const body = paragraphs.map((p) => `<p style="margin: 0 0 12px; color: #333;">${escapeHtml(p)}</p>`).join('');
  const list = items.length
    ? `<ul style="padding-left: 18px; color: #333;">${items.map((i) => `<li style="margin: 4px 0;">${escapeHtml(i)}</li>`).join('')}</ul>`
    : '';
  return `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; max-width: 560px;">
      <p style="color: #6a57e5; font-weight: bold; margin: 0 0 8px;">Hallos quiz classes</p>
      <h2 style="margin: 0 0 12px;">${escapeHtml(heading)}</h2>
      <p style="margin: 0 0 12px; color: #333;">Hi ${escapeHtml(firstname || 'there')},</p>
      ${body}
      ${list}
      <p style="margin: 24px 0;">
        <a href="${escapeHtml(actionUrl)}" style="background: #6a57e5; color: #ffffff; padding: 12px 22px; border-radius: 999px; text-decoration: none; font-weight: bold;">
          ${escapeHtml(actionLabel)}
        </a>
      </p>
    </div>`;
}

async function hostOf(userId) {
  const [row] = await sequelize.query('SELECT firstname, email FROM "Users" WHERE id = :userId', {
    replacements: { userId },
    type: QueryTypes.SELECT,
  });
  return row ?? null;
}

const MESSAGES = {
  approved: ({ title, startsAt }) => ({
    subject: `Approved: ${title}`,
    heading: 'Your quiz class is approved',
    paragraphs: [
      `${title} is approved and open for registration.`,
      startsAt ? `It starts ${new Date(startsAt).toUTCString()}.` : '',
      'The rewards are held from your wallet until the quiz ends.',
    ].filter(Boolean),
    actionLabel: 'View your quiz class',
  }),
  awaiting_funds: ({ title, amount, currency, deadline }) => ({
    subject: `Approved, add rewards: ${title}`,
    heading: 'Approved. Now add the rewards',
    paragraphs: [
      `${title} is approved, but your wallet doesn’t have enough for the rewards.`,
      `Top up your wallet and tap Pay rewards. The rewards cost ${formatMoney(amount, currency)}.`,
      deadline ? `If they aren’t paid by ${new Date(deadline).toUTCString()}, the quiz is cancelled.` : '',
    ].filter(Boolean),
    actionLabel: 'Pay rewards',
  }),
  changes_requested: ({ title, reason, notes = [] }) => ({
    subject: `Changes needed: ${title}`,
    heading: 'Your quiz class needs a few changes',
    paragraphs: [`Our team looked at ${title} and asked for changes before it can go ahead.`, reason ? `What to change: ${reason}` : ''].filter(Boolean),
    items: notes.map((n) => `Question ${n.position}: ${n.note}`),
    actionLabel: 'Make the changes',
  }),
  rejected: ({ title, reason }) => ({
    subject: `Not approved: ${title}`,
    heading: 'Your quiz class wasn’t approved',
    paragraphs: [`We couldn’t approve ${title}.`, reason ? `Why: ${reason}` : '', 'You can create a new quiz class at any time.'].filter(Boolean),
    actionLabel: 'See your quiz classes',
  }),
  paid_out: ({ title, currency, prizes, returned, winners, entryFees = {} }) => ({
    subject: `Paid out: ${title}`,
    heading: 'Your quiz class is paid out',
    paragraphs: [
      winners > 0
        ? `${formatMoney(prizes, currency)} in prizes went to ${winners} winner${winners === 1 ? '' : 's'}.`
        : 'Nobody won a prize this time.',
      returned > 0 ? `${formatMoney(returned, currency)} of unused rewards is back in your wallet.` : '',
      ...Object.entries(entryFees)
        .filter(([, f]) => f.host > 0)
        .map(([c, f]) => `Your share of the entry fees, ${formatMoney(f.host, c)}, is in your wallet.`),
    ].filter(Boolean),
    actionLabel: 'See the results',
  }),
  cancelled: ({ title, reason, refunded, currency }) => ({
    subject: `Cancelled: ${title}`,
    heading: 'Your quiz class was cancelled',
    paragraphs: [
      `${title} was cancelled.`,
      reason ? `Why: ${reason}` : '',
      refunded > 0 ? `${formatMoney(refunded, currency)} of held rewards is back in your wallet.` : '',
    ].filter(Boolean),
    actionLabel: 'See your quiz class',
  }),
};

/** Emails the host. `kind` is a key of MESSAGES; `data` fills it in. Never throws. */
async function tellHost(hostId, episodeId, kind, data) {
  try {
    const host = await hostOf(hostId);
    if (!host?.email) return;
    const message = MESSAGES[kind](data);
    await transporter.sendMail({
      from: `"hallos Team" <${process.env.EMAIL_USER}>`,
      to: host.email,
      subject: message.subject.slice(0, 150),
      html: layout({ firstname: host.firstname, ...message, actionUrl: manageUrl(episodeId) }),
    });
  } catch (error) {
    console.error(`[LiveQuiz] Email "${kind}" to host ${hostId} failed:`, error.message);
  }
}

// ---- Contestants ----

/** The quiz class page contestants see. */
const quizUrl = (episodeId) => `${process.env.CLIENT_URL || 'https://hallos.net'}/quiz-classes/${episodeId}`;
const when = (date) => (date ? new Date(date).toUTCString() : '');

const REFUND_REASONS = {
  duplicate: 'you were already registered',
  not_available: 'the place was no longer available by the time the payment arrived',
  amount_mismatch: 'the payment didn’t match the entry fee',
};

const CONTESTANT_MESSAGES = {
  registered: ({ title, startsAt }) => ({
    subject: `You’re in: ${title}`,
    heading: 'You’re registered',
    paragraphs: [`Your place in ${title} is confirmed.`, startsAt ? `It starts ${when(startsAt)}. We’ll remind you before it begins.` : ''].filter(Boolean),
    actionLabel: 'See the quiz class',
  }),
  reminder_day: ({ title, startsAt }) => ({
    subject: `Coming up: ${title}`,
    heading: 'Your quiz class is coming up',
    paragraphs: [`${title} starts ${when(startsAt)}.`, 'Join a few minutes early to settle in.'],
    actionLabel: 'See the quiz class',
  }),
  reminder_soon: ({ title }) => ({
    subject: `Starting soon: ${title}`,
    heading: 'Your quiz class starts soon',
    paragraphs: [`${title} starts in a few minutes. Get ready!`],
    actionLabel: 'Go to the quiz class',
  }),
  rescheduled: ({ title, startsAt }) => ({
    subject: `New time: ${title}`,
    heading: 'Your quiz class has a new time',
    paragraphs: [`The host moved ${title}. It now starts ${when(startsAt)}.`, 'Your place is kept.'],
    actionLabel: 'See the quiz class',
  }),
  cancelled: ({ title, reason, amount, currency, method }) => ({
    subject: `Cancelled: ${title}`,
    heading: 'This quiz class was cancelled',
    paragraphs: [
      `${title} won’t go ahead.`,
      reason ? `Why: ${reason}` : '',
      amount > 0 && method === 'wallet' ? `Your ${formatMoney(amount, currency)} entry fee is back in your Hallos wallet.` : '',
      amount > 0 && method === 'card' ? `Your ${formatMoney(amount, currency)} entry fee is being refunded to your card. Banks usually take a few days to show it.` : '',
    ].filter(Boolean),
    actionLabel: 'Find another quiz class',
  }),
  payment_refunding: ({ title, reason }) => ({
    subject: `Refund on its way: ${title}`,
    heading: 'We’re refunding your payment',
    paragraphs: [
      `Your card payment for ${title} couldn’t be used because ${REFUND_REASONS[reason] || 'the place was no longer available'}.`,
      'We’re sending it back to your card in full. Banks usually take a few days to show it.',
    ],
    actionLabel: 'See the quiz class',
  }),
  won: ({ title, amount, currency }) => ({
    subject: `You won in ${title}`,
    heading: 'You won!',
    paragraphs: [
      `Well played in ${title}.`,
      `${formatMoney(amount, currency)} is in your Hallos wallet. You can withdraw it any time.`,
    ],
    actionLabel: 'See the results',
  }),
  refunded: ({ amount, currency }) => ({
    subject: 'Your quiz class refund was sent',
    heading: 'Refund sent',
    paragraphs: [`We sent ${formatMoney(amount, currency)} back to your card. Your bank may take a few days to show it.`],
    actionLabel: 'See the quiz class',
  }),
};

/** Emails a contestant. `kind` is a key of CONTESTANT_MESSAGES. Never throws. */
async function tellContestant(userId, episodeId, kind, data) {
  try {
    const person = await hostOf(userId);
    if (!person?.email) return;
    const message = CONTESTANT_MESSAGES[kind](data);
    await transporter.sendMail({
      from: `"hallos Team" <${process.env.EMAIL_USER}>`,
      to: person.email,
      subject: message.subject.slice(0, 150),
      html: layout({ firstname: person.firstname, ...message, actionUrl: kind === 'cancelled' ? `${process.env.CLIENT_URL || 'https://hallos.net'}/quiz-classes` : quizUrl(episodeId) }),
    });
  } catch (error) {
    console.error(`[LiveQuiz] Email "${kind}" to contestant ${userId} failed:`, error.message);
  }
}

module.exports = { tellHost, tellContestant, manageUrl, quizUrl, MESSAGES, CONTESTANT_MESSAGES, escapeHtml };
