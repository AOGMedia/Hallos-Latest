/**
 * What an AI player "knows" about each question: the answer a real AI gave
 * ({ answer, confidence }), asked once per question and kept.
 *
 * Most questions are prepared ahead by the background job (warmer.js), so a
 * game usually starts with every answer already saved and sends nothing.
 * Anything not yet prepared is asked in one request for the whole game; the
 * game waits at most `deadlineMs` for it, and an answer that arrives later is
 * still saved for next time.
 *
 * Only the question and its options are ever sent. If the "Use real AI"
 * setting is off, a service is busy, or anything fails, the missing questions
 * are simply left out and the AI player uses its built-in brain for them.
 * Nobody playing can tell, and no error ever reaches them.
 */
const settings = require('../settings');
const store = require('./store');
const chain = require('./chain');
const { askAndSave, pendingFor } = require('./asker');

// How long a live request may keep trying after the game stops waiting (its answers are kept).
const LIVE_BUDGET_MS = 12_000;

const llmEnabled = () => settings.isRegistered() && settings.setting('llm_enabled') === true;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/**
 * @param questions  [{ id, questionText, options, difficulty }]
 * @param deadlineMs how long the caller can wait; never longer
 * @returns Map questionId → { answer, confidence }
 */
async function getKnowledge(questions, { deadlineMs = 0 } = {}) {
  const startedAt = Date.now();
  const known = new Map();
  if (!llmEnabled() || !questions.length) return known;

  let saved;
  try {
    saved = await store.lookup(questions.map((q) => q.id));
  } catch (error) {
    console.warn('[QuizBots] Could not read saved AI answers:', error.message);
    return known;
  }

  const waiting = [];
  const toAsk = [];
  for (const q of questions) {
    const s = saved.get(q.id);
    if (!s) continue;
    if (s.answer) {
      known.set(q.id, { answer: s.answer, confidence: s.confidence ?? 0.6 });
      continue;
    }
    if (s.resting) continue; // the AI couldn't answer it recently; tried again later
    const item = { id: q.id, hash: s.hash, questionText: q.questionText, options: q.options };
    const pending = pendingFor(item);
    if (pending) waiting.push([q.id, pending]);
    else toAsk.push(item);
  }

  if (toAsk.length && chain.anyAvailable('live')) {
    askAndSave(toAsk, { purpose: 'live', deadlineAt: Date.now() + LIVE_BUDGET_MS });
    for (const item of toAsk) {
      const pending = pendingFor(item);
      if (pending) waiting.push([item.id, pending]);
    }
  }

  if (waiting.length) {
    const arrived = new Map();
    const all = Promise.all(
      waiting.map(([id, pending]) => pending.then((answer) => answer && arrived.set(id, answer)))
    );
    await Promise.race([all, sleep(startedAt + deadlineMs - Date.now())]);
    for (const [id, answer] of arrived) known.set(id, answer);
  }
  // A copy: answers that arrive after this point don't change a plan already being built.
  return new Map(known);
}

module.exports = { getKnowledge, llmEnabled };
