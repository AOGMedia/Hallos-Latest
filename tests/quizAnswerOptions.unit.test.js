/**
 * Questions can have five options (a to e). An answer of "e" must be saved like
 * any other: when it was refused, the player's answer was lost, the AI waited
 * for it, and the game hung on "Leo is choosing" until it ended.
 */
// The models only need a Sequelize instance to be defined; this one never
// connects (nothing listens on port 1), so no real database is ever reached.
jest.mock('../config/db', () => {
  const { Sequelize } = require('sequelize');
  return new Sequelize('postgres://none:none@127.0.0.1:1/none', { logging: false });
});

const QuizQuestion = require('../models/QuizQuestion');
const QuizMatchAnswer = require('../models/QuizMatchAnswer');
const QuizTournamentAnswer = require('../models/QuizTournamentAnswer');
const sanitizer = require('../middleware/quizInputSanitizer');

const answerOk = (Model, selectedAnswer) =>
  Model.build({ selectedAnswer }).validate({ fields: ['selectedAnswer'] }).then(() => true, () => false);

describe('five-option questions', () => {
  test('a question may have its right answer on e', async () => {
    await expect(QuizQuestion.build({ correctAnswer: 'e' }).validate({ fields: ['correctAnswer'] })).resolves.toBeDefined();
  });

  test.each([['lobby games', QuizMatchAnswer], ['tournaments', QuizTournamentAnswer]])('%s save every option, and timeouts', async (_, Model) => {
    for (const option of ['a', 'b', 'c', 'd', 'e', 'timeout']) expect(await answerOk(Model, option)).toBe(true);
  });

  test.each([['lobby games', QuizMatchAnswer], ['tournaments', QuizTournamentAnswer]])('%s still refuse anything else', async (_, Model) => {
    for (const option of ['f', 'z', '', 'ab']) expect(await answerOk(Model, option)).toBe(false);
  });

  test('the answer input check takes a to e', () => {
    const base = { matchId: 'm', questionId: 'q', clientTimestamp: Date.now() };
    expect(sanitizer.validateAnswerInput({ ...base, answer: 'e' }).valid).toBe(true);
    expect(sanitizer.validateAnswerInput({ ...base, answer: 'f' }).valid).toBe(false);
  });
});
