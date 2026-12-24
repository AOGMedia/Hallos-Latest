const { QueryTypes } = require('sequelize');
const sequelize = require('../../config/db');
const transporter = require('../../services/mailTransport');
const inbox = require('../inbox');

/**
 * Telling buyers, sellers and staff what happened to an order or a store: an
 * email and an item in the person's in-app list (the bell). Called after the
 * change is saved, and never allowed to fail or slow the request: everything
 * runs afterwards and errors are only logged.
 */
const SITE = () => process.env.CLIENT_URL || 'https://hallos.net';
const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const money = (minor, currency) =>
  `${currency === 'USD' ? '$' : '₦'}${(Number(minor) / 100).toLocaleString('en-US', { minimumFractionDigits: Number(minor) % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const day = (date) => (date ? new Date(date).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' }) : '');

const buyerPath = (o) => `/dashboard/orders/${o.id}`;
const sellerPath = () => '/dashboard/store/orders';

function layout({ firstname, heading, paragraphs, actionLabel, actionUrl }) {
  const body = paragraphs.map((p) => `<p style="margin: 0 0 12px; color: #333;">${escapeHtml(p)}</p>`).join('');
  return `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; max-width: 560px;">
      <p style="color: #6a57e5; font-weight: bold; margin: 0 0 8px;">Hallos marketplace</p>
      <h2 style="margin: 0 0 12px;">${escapeHtml(heading)}</h2>
      <p style="margin: 0 0 12px; color: #333;">Hi ${escapeHtml(firstname || 'there')},</p>
      ${body}
      <p style="margin: 24px 0;">
        <a href="${escapeHtml(actionUrl)}" style="background: #6a57e5; color: #ffffff; padding: 12px 22px; border-radius: 999px; text-decoration: none; font-weight: bold;">${escapeHtml(actionLabel)}</a>
      </p>
    </div>`;
}

/**
 * Every message: who gets it (`to`: 'buyer' | 'seller'), the bell's title and
 * line, and whether it is worth an email too.
 */
const MESSAGES = {
  paid_seller: (o) => ({
    to: 'seller', email: true, path: sellerPath(o),
    title: `New order: ${o.offer_title}`,
    body: `${money(o.gross_minor, o.currency)} is held by Hallos. ${o.offer_type === 'physical' ? 'Ship' : 'Deliver'} it by ${day(o.deliver_by)}.`,
    action: 'Open your orders',
  }),
  shipped: (o) => ({
    to: 'buyer', email: true, path: buyerPath(o),
    title: `On the way: ${o.offer_title}`,
    body: `${o.tracking ? `Tracking: ${o.tracking}. ` : ''}Tap “I got it” when it arrives, or tell us if it doesn’t.`,
    action: 'See your order',
  }),
  delivered: (o) => ({
    to: 'buyer', email: true, path: `${buyerPath(o)}`,
    title: `Did your order arrive? ${o.offer_title}`,
    body: `Check it, then confirm by ${day(o.confirm_by)} so the seller gets paid. If something’s wrong, report it and your money stays held.`,
    action: 'Check your order',
  }),
  reminder: (o) => ({
    to: 'buyer', email: true, path: `${buyerPath(o)}`,
    title: `Please confirm: ${o.offer_title}`,
    body: `The seller is waiting to be paid. Confirm you got it, or report a problem, by ${day(o.confirm_by)}.`,
    action: 'Confirm your order',
  }),
  confirmed: (o) => ({
    to: 'seller', email: true, path: sellerPath(o),
    title: `Paid: ${o.offer_title}`,
    body: `The buyer confirmed. ${money(Number(o.released_minor) - Number(o.fee_minor), o.currency)} is in your wallet, after the Hallos fee.`,
    action: 'See your earnings',
  }),
  problem: (o) => ({
    to: 'seller', email: true, path: sellerPath(o),
    title: `The buyer reported a problem: ${o.offer_title}`,
    body: `Reply by ${day(o.reply_by)} to sort it out. If you can’t agree, Hallos decides. The money stays held until then.`,
    action: 'Reply to the buyer',
  }),
  message_to_seller: (o) => ({ to: 'seller', email: false, path: sellerPath(o), title: `New message about ${o.offer_title}`, body: 'The buyer replied.' }),
  message_to_buyer: (o) => ({ to: 'buyer', email: false, path: buyerPath(o), title: `New message about ${o.offer_title}`, body: 'The seller replied.' }),
  late: (o) => ({
    to: 'buyer', email: true, path: buyerPath(o),
    title: `The seller is late: ${o.offer_title}`,
    body: `It wasn’t delivered by ${day(o.deliver_by)}. You can cancel and get ${money(o.gross_minor, o.currency)} back in your wallet at once, or keep waiting.`,
    action: 'See your order',
  }),
  cancelled_by_buyer: (o) => ({
    to: 'seller', email: true, path: sellerPath(o),
    title: `Cancelled: ${o.offer_title}`,
    body: 'The buyer cancelled because it wasn’t delivered in time. Their money went back to them.',
    action: 'Open your orders',
  }),
  cancelled_by_seller: (o) => ({
    to: 'buyer', email: true, path: buyerPath(o),
    title: `Cancelled and refunded: ${o.offer_title}`,
    body: `The seller couldn’t deliver it. ${money(o.gross_minor, o.currency)} is back in your wallet.`,
    action: 'See your order',
  }),
  with_hallos_buyer: (o) => ({
    to: 'buyer', email: true, path: buyerPath(o),
    title: `Hallos is looking at your order: ${o.offer_title}`,
    body: o.hallos_reason === 'no_answer'
      ? 'You didn’t confirm in time, so our team will check the order. You can still confirm or report a problem.'
      : 'You and the seller didn’t settle it, so our team will decide. Your money stays held until then.',
    action: 'See your order',
  }),
  with_hallos_seller: (o) => ({
    to: 'seller', email: true, path: sellerPath(o),
    title: `Hallos is looking at an order: ${o.offer_title}`,
    body: o.hallos_reason === 'no_answer'
      ? 'The buyer didn’t answer in time, so our team will check the order and decide.'
      : 'You and the buyer didn’t settle the problem, so our team will decide.',
    action: 'Open your orders',
  }),
  decided_buyer: (o) => ({ to: 'buyer', email: true, path: buyerPath(o), title: `Decision on your order: ${o.offer_title}`, body: decisionLine(o, 'buyer'), action: 'See your order' }),
  decided_seller: (o) => ({ to: 'seller', email: true, path: sellerPath(o), title: `Decision on an order: ${o.offer_title}`, body: decisionLine(o, 'seller'), action: 'Open your orders' }),
};

function decisionLine(o, as) {
  const refunded = money(o.refunded_minor, o.currency);
  const paid = money(Number(o.released_minor) - Number(o.fee_minor), o.currency);
  const why = o.decision_note ? ` Reason: ${o.decision_note}` : '';
  if (o.decision_outcome === 'refund') return (as === 'buyer' ? `${refunded} is back in your wallet.` : 'The buyer was refunded in full.') + why;
  if (o.decision_outcome === 'release') return (as === 'buyer' ? 'The payment went to the seller.' : `${paid} is in your wallet, after the Hallos fee.`) + why;
  return (as === 'buyer' ? `${refunded} is back in your wallet; the rest went to the seller.` : `${paid} is in your wallet; ${refunded} went back to the buyer.`) + why;
}

async function person(userId) {
  const [row] = await sequelize.query('SELECT firstname, email FROM "Users" WHERE id = :userId', { replacements: { userId }, type: QueryTypes.SELECT });
  return row ?? null;
}

async function deliver(userId, message) {
  inbox.send(userId, { kind: `marketplace.${message.kind}`, title: message.title, body: message.body, url: message.path });
  if (!message.email) return;
  const who = await person(userId);
  if (!who?.email) return;
  await transporter.sendMail({
    from: `"hallos Team" <${process.env.EMAIL_USER}>`,
    to: who.email,
    subject: message.title.slice(0, 150),
    html: layout({ firstname: who.firstname, heading: message.title, paragraphs: [message.body], actionLabel: message.action, actionUrl: `${SITE()}${message.path}` }),
  });
}

/** Tells the right side of an order about `kind` (a key of MESSAGES). `o`: the order row after the change. Never throws. */
function order(kind, o) {
  setImmediate(async () => {
    try {
      const message = { kind, ...MESSAGES[kind](o) };
      await deliver(message.to === 'buyer' ? o.buyer_id : o.seller_id, message);
    } catch (error) {
      console.error(`[Marketplace] Notice "${kind}" for order ${o?.id} failed:`, error.message);
    }
  });
}

const STORE_MESSAGES = {
  approved: (v) => ({ title: `${v.store_name} is open`, body: 'Your store is approved. Add your first offer so buyers can find you.', action: 'Open your store' }),
  rejected: (v) => ({ title: `About your store application`, body: `We couldn’t approve ${v.store_name} yet. Reason: ${v.status_reason}`, action: 'See your store' }),
  suspended: (v) => ({ title: `${v.store_name} is suspended`, body: `Your offers are off sale. Orders already paid carry on. Reason: ${v.status_reason}`, action: 'See your store' }),
  reinstated: (v) => ({ title: `${v.store_name} is open again`, body: 'Your published offers are back on sale.', action: 'Open your store' }),
};

/** Tells a seller about a staff decision on their store. Never throws. */
function store(kind, v) {
  setImmediate(async () => {
    try {
      await deliver(v.user_id, { kind: `store_${kind}`, email: true, path: '/dashboard/store', ...STORE_MESSAGES[kind](v) });
    } catch (error) {
      console.error(`[Marketplace] Store notice "${kind}" failed:`, error.message);
    }
  });
}

/** Staff email alerts (each staff member chooses theirs in the admin app). Never throws. */
function staff(key, details) {
  try {
    require('../../services/staffAlertService').notify(key, details);
  } catch (error) {
    console.error(`[Marketplace] Staff alert "${key}" failed:`, error.message);
  }
}

module.exports = { order, store, staff, money };
