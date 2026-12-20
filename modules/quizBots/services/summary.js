const sequelize = require('../../../config/db');
const QuizMatch = require('../../../models/QuizMatch');
const QuizQuestion = require('../../../models/QuizQuestion');
const QuizMatchAnswer = require('../../../models/QuizMatchAnswer');
const lobbyService = require('../../../services/lobbyService');
const roster = require('../personas/roster');
const { errors } = require('../errors');

/**
 * The end-of-game comparison: both players' answers side by side, question by
 * question. Only for the person who played, and only once the game is over
 * (it shows the right answers).
 *
 * Everything comes from what was actually recorded (quiz_match_answers), never
 * from the AI's plan, so it shows exactly what happened, including answers the
 * server turned into timeouts.
 */

// A person's app reports whole seconds since the question appeared; the server
// keeps the difference as `latency` (ms). The AI reports the same way.
const shownSeconds = (answer) => {
  if (!answer || answer.selectedAnswer === 'timeout') return null;
  const ms = Number(answer.latency);
  return Number.isFinite(ms) ? Math.min(10, Math.max(0, Math.round(ms / 100) / 10)) : null;
};

// The real answering time, kept since games started recording it.
const recordedSeconds = (participant, answer) => {
  const t = participant?.answerTimes?.[(participant.answers || []).indexOf(answer?.id)];
  return Number.isFinite(t) ? t : null;
};

const side = (answer, question, participant) => {
  if (!answer) return { answer: null, correct: false, seconds: null, points: 0, timedOut: true };
  const timedOut = answer.selectedAnswer === 'timeout';
  const correct = !!answer.isCorrect;
  return {
    answer: timedOut ? null : answer.selectedAnswer,
    correct,
    seconds: recordedSeconds(participant, answer) ?? shownSeconds(answer),
    // The same rule submitAnswer scored with, from the same stored time.
    points: correct ? lobbyService.calculatePoints(question.difficulty, Number(answer.responseTime)) : 0,
    timedOut,
  };
};

async function matchSummary(matchId, humanId) {
  humanId = Number(humanId);
  const [rows] = await sequelize.query(
    'SELECT persona_key, bot_user_id, human_user_id FROM quiz_bot_matches WHERE match_id = :matchId',
    { replacements: { matchId } }
  );
  const row = rows[0];
  if (!row || Number(row.human_user_id) !== humanId) throw errors.matchNotFound();

  const match = await QuizMatch.findByPk(matchId);
  if (!match) throw errors.matchNotFound();
  if (match.status === 'active' || match.status === 'pending') throw errors.stillPlaying();

  const botId = Number(row.bot_user_id);
  const ids = Array.isArray(match.questions) ? match.questions : [];
  const [questions, answers] = await Promise.all([
    QuizQuestion.findAll({ where: { id: ids } }),
    QuizMatchAnswer.findAll({ where: { matchId } }),
  ]);
  const questionById = new Map(questions.map((q) => [q.id, q]));
  const answerOf = (userId, questionId) => answers.find((a) => Number(a.userId) === userId && a.questionId === questionId);

  const participants = Array.isArray(match.participants) ? match.participants : [];
  const me = participants.find((p) => Number(p.userId) === humanId) || {};
  const ai = participants.find((p) => Number(p.userId) === botId) || {};
  const persona = roster.byKey(row.persona_key);

  return {
    matchId,
    status: match.status,
    endedBy: me.status === 'forfeited' ? 'you_left' : ai.status === 'forfeited' ? 'opponent_left' : 'completed',
    winnerId: match.winnerId != null ? Number(match.winnerId) : null,
    you: { userId: humanId, score: Number(me.score || 0) },
    opponent: {
      ...(persona ? roster.publicPersona(persona, botId) : { userId: botId, nickname: ai.nickname, avatarUrl: ai.avatarUrl, isBot: true }),
      score: Number(ai.score || 0),
    },
    questions: ids
      .map((id, index) => {
        const q = questionById.get(id);
        if (!q) return null;
        return {
          number: index + 1,
          questionText: q.questionText,
          options: q.options,
          difficulty: q.difficulty,
          correctAnswer: q.correctAnswer,
          you: side(answerOf(humanId, id), q, me),
          opponent: side(answerOf(botId, id), q, ai),
        };
      })
      .filter(Boolean),
  };
}

module.exports = { matchSummary };
