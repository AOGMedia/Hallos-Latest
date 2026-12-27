const refunds = require('../services/paymentRefundService');

const handle = (action) => async (req, res) => {
  try {
    return res.status(200).json({ success: true, data: await action(req) });
  } catch (error) {
    if (error instanceof refunds.RefundError) {
      return res.status(error.status).json({ success: false, message: error.message, ...(error.code ? { code: error.code } : {}) });
    }
    console.error('[Admin Payments] Request failed:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

exports.listPayments = handle((req) => refunds.listPayments(req.query));
exports.listRefunds = handle((req) => refunds.listRefunds(req.query));
exports.preview = handle((req) => refunds.preview({ source: req.params.source, id: req.params.id }));
exports.refund = handle((req) =>
  refunds.refund({
    source: req.params.source,
    id: req.params.id,
    reason: req.body.reason,
    acceptShortfall: req.body.acceptShortfall,
    actor: req.user,
  })
);
exports.recheck = handle((req) => refunds.recheck(req.params.id));

// Creator earnings that never reached the ledger (super admin only).
const missed = require('../services/missedEarningsService');
const handleMissed = (action) => async (req, res) => {
  try {
    return res.status(200).json({ success: true, data: await action(req) });
  } catch (error) {
    if (error instanceof missed.MissedEarningsError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('[Admin Payments] Missed earnings request failed:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};
exports.listMissedEarnings = handleMissed(() => missed.listMissed());

// Live and test mode for the payment gateways (super admin only).
const gatewayMode = require('../services/gatewayModeService');
const handleGateway = (action) => async (req, res) => {
  try {
    return res.status(200).json({ success: true, data: await action(req) });
  } catch (error) {
    if (error instanceof gatewayMode.GatewayModeError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('[Admin Payments] Gateway settings request failed:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};
exports.gatewaySettings = handleGateway(() => gatewayMode.getSettings());
exports.setGatewayMode = handleGateway((req) =>
  gatewayMode.setMode({ gateway: req.params.gateway, mode: req.body.mode, note: req.body.note, actor: req.user })
);
exports.addTestAccount = handleGateway((req) => gatewayMode.addTestAccount({ userId: req.body.userId, actor: req.user }));
exports.removeTestAccount = handleGateway((req) => gatewayMode.removeTestAccount({ userId: req.params.userId }));

// Platform settings editable without a redeploy (super admin only).
const settings = require('../services/platformSettingsService');
const handleSettings = (action) => async (req, res) => {
  try {
    return res.status(200).json({ success: true, data: await action(req) });
  } catch (error) {
    if (error instanceof settings.SettingsError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('[Admin Settings] Request failed:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};
// ?types=all: the admin app understands number, text and switch settings too.
// Without it (an older admin app) only money and percent settings are listed.
const allTypes = (req) => req.query.types === 'all';
exports.listSettings = handleSettings((req) => settings.list({ allTypes: allTypes(req) }));
exports.updateSetting = handleSettings((req) =>
  settings.set({ key: req.params.key, value: req.body.value, note: req.body.note, actor: req.user, allTypes: allTypes(req) })
);
exports.resetSetting = handleSettings((req) => settings.reset({ key: req.params.key, actor: req.user, allTypes: allTypes(req) }));

// In-app announcements (notifications.view / notifications.manage).
const announcements = require('../services/announcementService');
const handleAnnouncements = (action) => async (req, res) => {
  try {
    return res.status(200).json({ success: true, data: await action(req) });
  } catch (error) {
    if (error instanceof announcements.AnnouncementError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('[Admin Announcements] Request failed:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};
exports.listAnnouncements = handleAnnouncements((req) => announcements.list({ status: req.query.status }));
exports.createAnnouncement = handleAnnouncements((req) => announcements.create({ input: req.body, actor: req.user }));
exports.updateAnnouncement = handleAnnouncements((req) => announcements.update({ id: req.params.id, input: req.body }));
exports.endAnnouncement = handleAnnouncements((req) => announcements.endNow({ id: req.params.id }));
exports.deleteAnnouncement = handleAnnouncements((req) => announcements.remove({ id: req.params.id }));

// Growth insights: engagement, funnel, creator leaderboard (dashboard.view).
const insights = require('../services/insightsService');
const handleInsights = (action) => async (req, res) => {
  try {
    return res.status(200).json({ success: true, data: await action(req) });
  } catch (error) {
    console.error('[Admin Insights] Request failed:', error);
    return res.status(500).json({ success: false, message: 'Couldn’t load these numbers. Please try again.' });
  }
};
exports.engagement = handleInsights((req) => insights.engagement({ days: req.query.days }));
exports.funnel = handleInsights((req) => insights.funnel({ days: req.query.days }));
exports.creatorLeaderboard = handleInsights((req) => insights.creators({ days: req.query.days, currency: req.query.currency }));

// Payments that reached a gateway but never got recorded (super admin only).
const stuck = require('../services/stuckPaymentsService');
const handleStuck = (action) => async (req, res) => {
  try {
    return res.status(200).json({ success: true, data: await action(req) });
  } catch (error) {
    if (error instanceof stuck.StuckPaymentError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('[Admin Payments] Stuck payments request failed:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};
exports.listStuckPayments = handleStuck((req) => stuck.listStuck({ days: req.query.days, refresh: req.query.refresh === '1' }));
exports.settleStuckPayment = handleStuck((req) => stuck.settle({ gateway: req.body.gateway, reference: req.body.reference, actor: req.user }));
exports.creditMissedEarnings = handleMissed((req) => missed.creditMissed({ purchaseIds: req.body.purchaseIds, actor: req.user }));

// Which gateway serves each currency and pays out withdrawals, Whop status and
// payment analytics (super admin only).
const gatewaySelection = require('../services/gatewaySelectionService');
const paymentAnalytics = require('../services/paymentAnalyticsService');
const handleSelection = (action) => async (req, res) => {
  try {
    return res.status(200).json({ success: true, data: await action(req) });
  } catch (error) {
    if (error instanceof gatewaySelection.GatewaySelectionError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    if (error.name === 'WhopApiError' || error.name === 'WhopUnavailableError') {
      return res.status(502).json({ success: false, message: `Whop: ${error.message}` });
    }
    console.error('[Admin Payments] Gateway request failed:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};
exports.gatewaySelection = handleSelection(() => gatewaySelection.getSettings());
exports.setGatewaySelection = handleSelection((req) =>
  gatewaySelection.set({ key: req.params.key, value: req.body.value, note: req.body.note, actor: req.user })
);
exports.whopStatus = handleSelection(async () => {
  const whop = require('../modules/whop');
  return {
    live: whop.config.describe('live'),
    test: whop.config.describe('test'),
    health: { live: whop.client.health('live'), test: whop.client.health('test') },
    reconcile: whop.reconcile.status(),
    webhookUrl: `${String(process.env.API_PUBLIC_URL || process.env.BACKEND_URL || '').replace(/\/+$/, '') || '<your API address>'}/api/webhooks/whop`,
  };
});
exports.whopTestConnection = handleSelection(async (req) => {
  const mode = req.body?.mode === 'test' ? 'test' : 'live';
  const whop = require('../modules/whop');
  if (!whop.config.canCharge(mode)) {
    throw new gatewaySelection.GatewaySelectionError(409, `Add ${whop.config.VARS[mode].key} and ${whop.config.VARS[mode].account} on the server first.`);
  }
  const started = Date.now();
  await whop.api.testConnection(mode);
  return { ok: true, mode, ms: Date.now() - started };
});
exports.whopPayoutMethods = handleSelection(async () => {
  const whop = require('../modules/whop');
  if (!whop.config.canCharge('live')) throw new gatewaySelection.GatewaySelectionError(409, 'Whop isn’t set up on the server yet.');
  return { methods: await whop.api.nigerianBankPayoutMethods('live') };
});
exports.whopReconcile = handleSelection(() => require('../modules/whop').reconcile.runOnce());
exports.payoutBalance = handleSelection((req) => require('../modules/whop').reconcile.checkBalance({ force: req.query.refresh === '1' }));
exports.paymentAnalytics = handleSelection((req) =>
  paymentAnalytics.overview({ days: req.query.days, gateway: req.query.gateway, includeTest: req.query.includeTest === '1' })
);
exports.paymentAttempts = handleSelection((req) =>
  paymentAnalytics.listAttempts({
    gateway: req.query.gateway,
    status: req.query.status,
    kind: req.query.kind,
    page: req.query.page,
    limit: req.query.limit,
    includeTest: req.query.includeTest === '1',
  })
);
exports.paymentDisputes = handleSelection((req) => paymentAnalytics.listDisputes({ status: req.query.status }));
