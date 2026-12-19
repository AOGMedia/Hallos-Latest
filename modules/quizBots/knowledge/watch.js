/**
 * Tells staff when AI players have had no AI service to ask for a while.
 * Games are never affected (AI players fall back to their built-in brain), so
 * this is a heads-up: a key may be wrong, a model retired, or the free
 * allowances too small for the traffic.
 *
 * Checked by the background job each tick. Raises once after OUTAGE_MS of
 * every service being unavailable, then stays quiet for QUIET_MS. In memory
 * on purpose: it is about this server, right now. Never throws.
 */
const OUTAGE_MS = 10 * 60_000;
const QUIET_MS = 6 * 60 * 60_000;

const PLAIN = {
  no_key: 'no key set on the server',
  busy: 'busy, resting for a moment',
  used_up: 'today’s free allowance is used up',
  full_today: 'reached today’s limit',
  wrong_key: 'the key was not accepted',
  model_gone: 'the model is no longer offered (change it with the *_MODELS setting)',
  refused: 'refused our requests',
  failing: 'not responding',
};

function createWatch({ lanesHealth, notify, now = Date.now }) {
  let downSince = null;
  let raisedAt = null;

  function check(enabled) {
    try {
      const at = now();
      const lanes = lanesHealth(at);
      const down = enabled && !lanes.some((l) => l.state === 'ready');
      if (!down) {
        downSince = null;
        return false;
      }
      if (downSince === null) downSince = at;
      if (at - downSince < OUTAGE_MS) return false;
      if (raisedAt !== null && at - raisedAt < QUIET_MS) return false;
      raisedAt = at;

      const byProvider = new Map();
      for (const l of lanes) {
        const list = byProvider.get(l.provider) || [];
        list.push(`${l.model}: ${PLAIN[l.state] || l.state}`);
        byProvider.set(l.provider, list);
      }
      notify('quizbots.ai_unavailable', {
        title: 'AI players can’t reach any AI service',
        lines: [
          `For the last ${Math.round((at - downSince) / 60_000)} minutes, every AI service was unavailable. AI players are still playing, using their built-in brain.`,
          ...[...byProvider].map(([provider, list]) => `${provider}: ${list.join('; ')}`),
        ],
      });
      return true;
    } catch (error) {
      console.error('[QuizBots] AI service watch:', error.message);
      return false;
    }
  }

  return { check, reset: () => ((downSince = null), (raisedAt = null)) };
}

module.exports = { createWatch, OUTAGE_MS, QUIET_MS, PLAIN };
