const { verify, sign, headersFor, WebhookSignatureError } = require('../../modules/whop/signature');

// The worked example from Whop's webhook guide (docs.whop.com/developer/guides/webhooks).
const DOCS = {
  secret: 'ws_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  id: 'msg_bQPHmO2eBnHYtWWuxAN9K3Xd',
  timestamp: 1786381404,
  body: '{"id":"msg_bQPHmO2eBnHYtWWuxAN9K3Xd","type":"payment.succeeded","api_version":"v1"}',
  signature: 'v1,046B11XXOpx7zrQSTM+XYW8FwYZ+NqHCuvMDAF5Wr/A=',
};
const docsHeaders = { 'webhook-id': DOCS.id, 'webhook-timestamp': String(DOCS.timestamp), 'webhook-signature': DOCS.signature };
const atDocsTime = DOCS.timestamp * 1000;

describe('Whop webhook signatures', () => {
  test('matches the signature in Whop’s documentation (whole ws_ secret as the key)', () => {
    expect(`v1,${sign(DOCS.secret, DOCS.id, DOCS.timestamp, DOCS.body)}`).toBe(DOCS.signature);
    const result = verify({ rawBody: DOCS.body, headers: docsHeaders, secrets: [{ mode: 'live', secret: DOCS.secret }], now: atDocsTime });
    expect(result).toEqual({ mode: 'live', id: DOCS.id, timestamp: DOCS.timestamp });
  });

  test('accepts the raw body as a Buffer', () => {
    expect(verify({ rawBody: Buffer.from(DOCS.body), headers: docsHeaders, secrets: [{ mode: 'live', secret: DOCS.secret }], now: atDocsTime }).mode).toBe('live');
  });

  test('tells live from sandbox by which secret signed it', () => {
    const secrets = [
      { mode: 'live', secret: 'ws_live_other' },
      { mode: 'test', secret: DOCS.secret },
    ];
    expect(verify({ rawBody: DOCS.body, headers: docsHeaders, secrets, now: atDocsTime }).mode).toBe('test');
  });

  test('rejects a stale or future timestamp (replays)', () => {
    const secrets = [{ mode: 'live', secret: DOCS.secret }];
    expect(() => verify({ rawBody: DOCS.body, headers: docsHeaders, secrets, now: atDocsTime + 6 * 60 * 1000 })).toThrow(WebhookSignatureError);
    expect(() => verify({ rawBody: DOCS.body, headers: docsHeaders, secrets, now: atDocsTime - 6 * 60 * 1000 })).toThrow(/window/);
    expect(verify({ rawBody: DOCS.body, headers: docsHeaders, secrets, now: atDocsTime + 4 * 60 * 1000 }).mode).toBe('live');
  });

  test('rejects a changed body, a wrong secret and missing headers', () => {
    const secrets = [{ mode: 'live', secret: DOCS.secret }];
    expect(() => verify({ rawBody: DOCS.body.replace('succeeded', 'failed'), headers: docsHeaders, secrets, now: atDocsTime })).toThrow(/match/);
    expect(() => verify({ rawBody: DOCS.body, headers: docsHeaders, secrets: [{ mode: 'live', secret: 'ws_wrong' }], now: atDocsTime })).toThrow(/match/);
    expect(() => verify({ rawBody: DOCS.body, headers: { 'webhook-id': DOCS.id }, secrets, now: atDocsTime })).toThrow(/Missing/);
    expect(() => verify({ rawBody: DOCS.body, headers: { ...docsHeaders, 'webhook-timestamp': 'yesterday' }, secrets, now: atDocsTime })).toThrow(/timestamp/);
    expect(() => verify({ rawBody: DOCS.body, headers: { ...docsHeaders, 'webhook-signature': 'v2,abc' }, secrets, now: atDocsTime })).toThrow(/v1/);
    expect(() => verify({ rawBody: DOCS.body, headers: docsHeaders, secrets: [{ mode: 'live', secret: '' }], now: atDocsTime })).toThrow(/match/);
  });

  test('accepts any one of several signatures (secret rotation)', () => {
    const headers = { ...docsHeaders, 'webhook-signature': `v1,AAAA ${DOCS.signature}` };
    expect(verify({ rawBody: DOCS.body, headers, secrets: [{ mode: 'live', secret: DOCS.secret }], now: atDocsTime }).mode).toBe('live');
  });

  test('standard whsec_ secrets are base64-decoded, as the spec says', () => {
    const secret = `whsec_${Buffer.from('a-standard-secret').toString('base64')}`;
    const body = '{"type":"payment.succeeded"}';
    const headers = headersFor(secret, body);
    expect(verify({ rawBody: body, headers, secrets: [{ mode: 'live', secret }] }).mode).toBe('live');
    // Using the base64 text itself as the key (no decoding) would not match.
    expect(() => verify({ rawBody: body, headers, secrets: [{ mode: 'live', secret: secret.slice('whsec_'.length) }] })).toThrow();
  });
});
