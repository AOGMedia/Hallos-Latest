jest.mock('../../services/staffAlertService', () => ({ notify: jest.fn() }));
// No database in these tests (config/db connects as soon as it loads).
jest.mock('../../config/db', () => ({ query: jest.fn(), transaction: jest.fn(), QueryTypes: { SELECT: 'SELECT' } }));

const api = require('../../modules/whop/api');
const selection = require('../../services/gatewaySelectionService');
const { fillFields, pickMethod, splitName } = require('../../modules/whop/payouts');
const { WhopApiError, WhopUnavailableError } = require('../../modules/whop/client');

describe('reading Whop payments', () => {
  const base = {
    id: 'pay_1',
    currency: 'ngn',
    status: 'paid',
    substatus: 'succeeded',
    total: { amount: '10390.00', currency: 'ngn', decimals: 2 },
    amount_after_fees: { amount: '9985.00', currency: 'ngn', decimals: 2 },
    refunded_amount: { amount: '0.00', currency: 'ngn', decimals: 2 },
    metadata: { reference: 'whp_1' },
    checkout_configuration_id: 'ch_1',
  };

  test('a paid payment, with Whop’s fee worked out', () => {
    expect(api.normalisePayment(base, 'live')).toMatchObject({
      id: 'pay_1',
      paid: true,
      failed: false,
      currency: 'NGN',
      totalMinor: 1039000,
      feeMinor: 40500,
      refundedMinor: 0,
      livemode: true,
      checkoutConfigurationId: 'ch_1',
      metadata: { reference: 'whp_1' },
    });
  });

  test('refunded, failed and disputed payments are told apart', () => {
    expect(api.normalisePayment({ ...base, substatus: 'refunded' }, 'live').paid).toBe(false);
    expect(api.normalisePayment({ ...base, status: 'open', substatus: 'failed' }, 'live')).toMatchObject({ paid: false, failed: true });
    expect(api.normalisePayment({ ...base, substatus: 'dispute_needs_response' }, 'live')).toMatchObject({ paid: true, disputed: true });
    expect(api.normalisePayment({ ...base, status: 'pending', substatus: 'pending' }, 'test')).toMatchObject({ paid: false, failed: false, livemode: false });
  });
});

describe('opening a Whop checkout', () => {
  beforeEach(() => {
    process.env.WHOP_ACCOUNT_ID = 'biz_live_unit';
    delete process.env.WHOP_CHECKOUT_SHAPE;
  });

  test('current API shape: one-time variant for the exact total, metadata as text', () => {
    const body = api.checkoutBody({
      mode: 'live',
      title: 'A very long title '.repeat(10),
      currency: 'NGN',
      chargeMinor: 1039050,
      metadata: { reference: 'whp_1', userId: 42, empty: '', skip: null },
      redirectUrl: 'https://hallos.net/payments/verify?gateway=whop',
      kind: 'purchase',
    });
    expect(body).toMatchObject({
      account_id: 'biz_live_unit',
      mode: 'payment',
      redirect_url: 'https://hallos.net/payments/verify?gateway=whop',
      metadata: { reference: 'whp_1', userId: '42' },
      variant: { billing_type: 'one_time', initial_price: 10390.5, currency: 'ngn', visibility: 'hidden' },
    });
    expect(body.variant.title.length).toBeLessThanOrEqual(80);
    expect(body.metadata).not.toHaveProperty('empty');
    expect(body.metadata).not.toHaveProperty('skip');
  });

  test('legacy API shape when WHOP_CHECKOUT_SHAPE=legacy', () => {
    process.env.WHOP_CHECKOUT_SHAPE = 'legacy';
    const body = api.checkoutBody({ mode: 'live', title: 'Top-up', currency: 'USD', chargeMinor: 1075, metadata: {}, redirectUrl: 'https://x', kind: 'topup' });
    expect(body.plan).toMatchObject({ company_id: 'biz_live_unit', currency: 'usd', initial_price: 10.75, plan_type: 'one_time' });
    expect(body.plan.product.external_identifier).toBe('hallos-topup');
  });
});

describe('gateway choice and failover', () => {
  afterEach(() => selection.resetForTests());

  test('defaults are exactly the behaviour before Whop', () => {
    selection.resetForTests();
    expect(selection.checkoutGateway('NGN')).toBe('paystack');
    expect(selection.checkoutGateway('USD')).toBe('stripe');
    expect(selection.withdrawalGateway('NGN')).toBe('paystack');
    expect(selection.withdrawalGateway('USD')).toBe('stripe');
    expect(selection.checkoutGateway('EUR')).toBeNull();
  });

  test('admins can put either currency on Whop', () => {
    selection.resetForTests({ checkout_ngn: 'whop', checkout_usd: 'whop', withdrawal_ngn: 'whop' });
    expect(selection.checkoutGateway('NGN')).toBe('whop');
    expect(selection.checkoutGateway('usd')).toBe('whop');
    expect(selection.withdrawalGateway('NGN')).toBe('whop');
  });

  test('outages fail over only when failover is on, refusals never do', async () => {
    selection.resetForTests({ checkout_ngn: 'whop' });
    const down = new WhopUnavailableError();
    const calls = [];
    const open = async (gateway) => {
      calls.push(gateway);
      if (gateway === 'whop') throw down;
      return { gateway };
    };
    await expect(selection.withFailover('NGN', open)).rejects.toBe(down);
    expect(calls).toEqual(['whop']);

    selection.resetForTests({ checkout_ngn: 'whop', failover: 'on' });
    calls.length = 0;
    expect(await selection.withFailover('NGN', open)).toEqual({ gateway: 'paystack' });
    expect(calls).toEqual(['whop', 'paystack']);

    const refused = new WhopApiError('Bad plan', { definite: true, status: 422 });
    calls.length = 0;
    await expect(selection.withFailover('NGN', async (g) => { calls.push(g); throw refused; })).rejects.toBe(refused);
    expect(calls).toEqual(['whop']);
  });

  test('outage detection across gateways', () => {
    expect(selection.isOutage(new WhopUnavailableError())).toBe(true);
    expect(selection.isOutage(new WhopApiError('x', { definite: false }))).toBe(true);
    expect(selection.isOutage(new WhopApiError('x', { definite: true, status: 400 }))).toBe(false);
    expect(selection.isOutage(Object.assign(new Error('x'), { response: { status: 503 } }))).toBe(true);
    expect(selection.isOutage(Object.assign(new Error('x'), { response: { status: 400 } }))).toBe(false);
    expect(selection.isOutage(Object.assign(new Error('x'), { statusCode: 500 }))).toBe(true);
    expect(selection.isOutage(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(selection.isOutage(new Error('Coupon expired'))).toBe(false);
  });
});

describe('Whop payouts to Nigerian banks', () => {
  const payout = { accountNumber: '0123456789', accountName: 'Ada Lovelace Obi', bankName: 'Guaranty Trust Bank' };

  test('fills the fields Whop asks for from the withdrawal', () => {
    const fields = fillFields(
      [
        { id: 'fld_bank_account_number', type: 'bank_account_number', label: 'Account number', required: true },
        { id: 'fld_bank_account_name', type: 'bank_account_name', label: 'Account name', required: true },
        { id: 'fld_bank_account_type', type: 'bank_account_type', label: 'Account type', input_type: 'options', options: ['Checking', 'Savings'], required: true },
        { id: 'fld_bank', type: 'bank', label: 'Bank', input_type: 'options', options: [{ label: 'Access Bank', value: 'acc' }, { label: 'Guaranty Trust Bank', value: 'gtb' }], required: true },
      ],
      payout
    );
    expect(fields).toEqual({ fld_bank_account_number: '0123456789', fld_bank_account_name: 'Ada Lovelace Obi', fld_bank_account_type: 'Savings', fld_bank: 'gtb' });
  });

  test('fills Whop’s Nigerian bank deposit fields (as the live account asks for them)', () => {
    const required = [
      { id: 'fld_bank_account_number', label: 'Bank Account Number', type: 'bank_account_number', input_type: 'text', required: true },
      { id: 'fld_bank_routing_number', label: 'CBN Bank Code', type: 'bank_routing_number', input_type: 'text', required: true },
      { id: 'fld_bill_reference_number', label: 'Message To Receiver', type: 'bill_reference_number', input_type: 'text', required: false },
    ];
    expect(fillFields(required, payout, { bankCode: '058' })).toEqual({
      fld_bank_account_number: '0123456789',
      fld_bank_routing_number: '058',
      fld_bill_reference_number: 'Hallos withdrawal',
    });
    // Without a bank code the payout stops with a clear message (and the money goes back).
    expect(() => fillFields(required, payout, {})).toThrow(/CBN Bank Code/);
  });

  test('stops with a clear message when Whop needs something Hallos doesn’t have', () => {
    expect(() => fillFields([{ id: 'fld_swift', label: 'SWIFT code', type: 'swift', required: true }], payout)).toThrow(/SWIFT code/);
    expect(fillFields([{ id: 'fld_swift', label: 'SWIFT code', type: 'swift', required: false }], payout)).toEqual({});
  });

  test('picks the creator’s bank when Whop lists it', () => {
    const methods = [
      { id: 'podst_generic', name: 'Bank transfer', parentId: null },
      { id: 'podst_gtb', name: 'GTBank Guaranty Trust', parentId: 'podst_generic' },
      { id: 'podst_access', name: 'Access Bank', parentId: 'podst_generic' },
    ];
    expect(pickMethod(methods, 'Access Bank Plc').id).toBe('podst_access');
    expect(pickMethod(methods, 'Unknown Microfinance').id).toBe('podst_generic');
    expect(pickMethod([], 'x')).toBeNull();
  });

  test('splits the account name for Whop’s recipient', () => {
    expect(splitName('Ada Lovelace Obi')).toEqual({ first: 'Ada Lovelace', last: 'Obi' });
    expect(splitName('Mononym')).toEqual({ first: 'Mononym', last: 'Mononym' });
  });
});
