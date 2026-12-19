/**
 * One request to one lane (an OpenAI-style chat completion), with a hard
 * timeout. Every failure becomes a LaneError with a `kind` the chain acts on:
 *
 *   rate_limited  too many requests just now: rest briefly
 *   used_up       today's free allowance is gone: rest until tomorrow
 *   auth          the key is missing, wrong or revoked
 *   bad_model     the model was renamed or retired
 *   bad_option    the model refused one of our extra options (we drop them and retry)
 *   bad_request   anything else the provider refused
 *   server        the provider is having trouble (5xx)
 *   timeout       no answer in time, or the network failed
 *   bad_reply     an answer came back but it was empty
 *
 * Messages never contain the key; provider bodies are cut short before logging.
 */
class LaneError extends Error {
  constructor(kind, message, { status = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'LaneError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const DAILY = /per.?day|daily|perday|rpd|day limit|free-models-per-day|quota.*exceeded.*day/i;
const MODEL = /model.*(not.?found|does not exist|decommission|deprecat|not supported|invalid|unknown)|no endpoints found|(unknown|invalid) model/i;
const OPTION = /reasoning|unsupported (parameter|value)|unrecognized|not supported with this model|response_format/i;

function retryAfterMs(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

function classify(status, bodyText, headers) {
  const body = String(bodyText || '').slice(0, 300);
  const detail = `HTTP ${status}: ${body.replace(/\s+/g, ' ')}`;
  const extra = { status, retryAfterMs: retryAfterMs(headers) };
  if (status === 401 || status === 403) return new LaneError('auth', detail, extra);
  if (status === 402) return new LaneError('used_up', detail, extra);
  if (status === 404) return new LaneError('bad_model', detail, extra);
  if (status === 429) return new LaneError(DAILY.test(body) ? 'used_up' : 'rate_limited', detail, extra);
  if (status === 400 || status === 422) {
    if (MODEL.test(body)) return new LaneError('bad_model', detail, extra);
    if (OPTION.test(body)) return new LaneError('bad_option', detail, extra);
    return new LaneError('bad_request', detail, extra);
  }
  if (status === 413) return new LaneError('bad_request', detail, extra);
  return new LaneError('server', detail, extra);
}

/**
 * @param lane      from lanes.js
 * @param messages  chat messages
 * @param options   { timeoutMs, withExtra (send lane.extra), fetchImpl }
 * @returns the reply text
 */
async function callLane(lane, messages, { timeoutMs = 8000, withExtra = true, fetchImpl = globalThis.fetch } = {}) {
  const key = lane.apiKey();
  if (!key) throw new LaneError('auth', 'No key set for this provider');

  const body = {
    model: lane.model,
    messages,
    temperature: 0.2,
    max_tokens: 1500,
    ...(lane.jsonMode ? { response_format: { type: 'json_object' } } : {}),
    ...(withExtra && lane.extra ? lane.extra : {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  let response;
  let text;
  try {
    response = await fetchImpl(lane.url(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...lane.headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    text = await response.text();
  } catch (error) {
    const aborted = error?.name === 'AbortError' || controller.signal.aborted;
    throw new LaneError('timeout', aborted ? `No answer within ${timeoutMs} ms` : `Network: ${error?.message || error}`);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) throw classify(response.status, text, response.headers);

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new LaneError('bad_reply', 'The reply was not JSON');
  }
  const content = json?.choices?.[0]?.message?.content;
  const reply = Array.isArray(content) ? content.map((part) => part?.text || '').join('') : content;
  if (!reply || !String(reply).trim()) throw new LaneError('bad_reply', 'The reply was empty');
  return String(reply);
}

module.exports = { callLane, LaneError, classify };
