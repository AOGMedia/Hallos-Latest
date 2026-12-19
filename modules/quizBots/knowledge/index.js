/**
 * What an AI player "knows" about each question: { answer, confidence } from a
 * real AI provider, saved per question.
 *
 * Step 1 has no providers yet, so it knows nothing and every AI player plays
 * from its built-in brain (brain/plan.js uses the question's own answer and the
 * player's level). The game is complete and fair either way: providers only
 * change which answer a player believes when they "know" it.
 *
 * @param questions  [{ id, questionText, options, difficulty }]
 * @param deadlineMs how long the caller can wait; never longer
 * @returns Map questionId → { answer, confidence }
 */
async function getKnowledge(questions, { deadlineMs = 0 } = {}) { // eslint-disable-line no-unused-vars
  return new Map();
}

module.exports = { getKnowledge };
