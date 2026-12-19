const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const sequelize = require('../../../config/db');
const User = require('../../../models/User');
const { PERSONAS } = require('../personas/roster');

/**
 * The platform accounts the AI players play as.
 *
 * A quiz match has to name real users (quiz_matches.winner_id and
 * quiz_match_answers.user_id reference "Users"), so each AI player gets one
 * account, created once and reused. Safety:
 *   - the email is on the reserved .invalid domain, so it can never receive mail
 *     (no reset link, no Google sign-in can ever match it)
 *   - the password is a random 48-byte secret that is hashed and thrown away
 *   - role 'quiz_bot', so staff can tell these apart in the admin app
 *   - never a quiz profile (user_quiz_stats), so they can't appear on any leaderboard
 *     and never show as an online player in the lobby
 */
const ROLE = 'quiz_bot';
const emailFor = (key) => `ai-${key}@quiz-bots.hallos.invalid`;

/** persona key → user id, and the reverse. Filled by ensureAccounts(). */
const userIdByKey = new Map();
const keyByUserId = new Map();

function remember(key, userId) {
  userIdByKey.set(key, Number(userId));
  keyByUserId.set(Number(userId), key);
}

async function ensureAccount(persona) {
  const [rows] = await sequelize.query('SELECT user_id FROM quiz_bot_accounts WHERE persona_key = :key', {
    replacements: { key: persona.key },
  });
  if (rows[0]) return remember(persona.key, rows[0].user_id);

  // An account left over from an earlier, interrupted run is reused, never duplicated.
  let user = await User.findOne({ where: { email: emailFor(persona.key) } });
  if (!user) {
    user = await User.create({
      firstname: persona.name,
      lastname: '(AI player)',
      email: emailFor(persona.key),
      password: await bcrypt.hash(crypto.randomBytes(48).toString('hex'), 10),
      role: ROLE,
      newsletterSubscribed: false,
    });
  }
  await sequelize.query(
    'INSERT INTO quiz_bot_accounts (persona_key, user_id) VALUES (:key, :userId) ON CONFLICT (persona_key) DO NOTHING',
    { replacements: { key: persona.key, userId: user.id } }
  );
  remember(persona.key, user.id);
}

/** Creates any missing AI player accounts. Never throws: a player that fails is simply not offered. */
async function ensureAccounts() {
  for (const persona of PERSONAS) {
    try {
      await ensureAccount(persona);
    } catch (error) {
      console.error(`⚠️ AI player ${persona.key} has no account; it won't be offered:`, error.message);
    }
  }
  return userIdByKey.size;
}

module.exports = {
  ensureAccounts,
  userIdFor: (key) => userIdByKey.get(key) ?? null,
  personaKeyFor: (userId) => keyByUserId.get(Number(userId)) ?? null,
  isBotUser: (userId) => keyByUserId.has(Number(userId)),
  botUserIds: () => [...keyByUserId.keys()],
  ROLE,
};
