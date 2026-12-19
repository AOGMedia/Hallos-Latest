/**
 * Asks the AI services about a batch of questions and saves what they say.
 *
 * Asking is shared: while a question is being asked, anyone else who needs it
 * (another game, the background job, another player starting the same
 * category) waits for that same answer instead of sending another request.
 */
const chain = require('./chain');
const store = require('./store');

const inflight = new Map(); // `${id}:${hash}` → Promise<{ answer, confidence } | null>
const keyOf = (q) => `${q.id}:${q.hash}`;

/** The pending answer for a question being asked right now, if any. */
const pendingFor = (q) => inflight.get(keyOf(q)) || null;

/**
 * @param items    [{ id, hash, questionText, options }]
 * @param options  { purpose, deadlineAt }
 * @returns Promise of the chain's result (or null); never rejects
 */
function askAndSave(items, { purpose, deadlineAt }) {
  const batch = chain
    .ask(items.map((q) => ({ questionText: q.questionText, options: q.options })), { purpose, deadlineAt })
    .then(async (result) => {
      if (result) {
        try {
          await store.save(items, result);
        } catch (error) {
          console.warn('[QuizBots] Could not save AI answers:', error.message);
        }
      }
      return result;
    })
    .catch((error) => {
      console.warn('[QuizBots] AI request failed:', error.message);
      return null;
    });

  items.forEach((q, i) => {
    const key = keyOf(q);
    const answer = batch.then((result) => result?.answers.get(i) || null);
    inflight.set(key, answer);
    answer.finally(() => {
      if (inflight.get(key) === answer) inflight.delete(key);
    });
  });
  return batch;
}

module.exports = { askAndSave, pendingFor, _inflight: inflight };
